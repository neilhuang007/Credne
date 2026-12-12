# Tier pi session storage in place using NTFS and the Windows Overlay Filter.
param([string]$AgentDir)

$ErrorActionPreference = 'Stop'
try {
    [Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'BelowNormal'
} catch {
    # Priority is advisory; it does not affect filesystem safety.
}

try {
    Add-Type -ReferencedAssemblies System.Runtime.Serialization,System.Xml -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public sealed class PiSessionStoragePass
{
    public int changed { get; set; }
    public long changedBytes { get; set; }
    public int directoriesChanged { get; set; }
    public int skipped { get; set; }
    public int error { get; set; }

    private const uint ReadData = 1, ReadAttributes = 0x80, DeleteAccess = 0x10000, Synchronize = 0x100000;
    private const string PinDirectory = "session-storage-active";
    private const uint ReadWrite = 0xC0000000;
    private const uint ShareReadWrite = 3, ShareAll = 7;
    private const uint Directory = 0x10, Reparse = 0x400, WofTag = 0x80000017;
    private const uint UnsafeAttributes = 0x00445040; // recall-on-data/open, encrypted, offline, device
    private const uint OpenReparsePoint = 0x00200000;
    private const uint GetCompression = 0x9003C, SetCompression = 0x9C040;
    private const uint GetBacking = 0x90310, DeleteBacking = 0x90314;
    private const int Standard = -1, Unknown = -2, Xpress4K = 0, Lzx = 1, Xpress16K = 3;
    private const int FileLimit = 12;
    private const long ByteLimit = 128L * 1024 * 1024;
    private const int DispositionInfo = 4, DirectoryInfo = 10, AttributeTagInfo = 9;

    [StructLayout(LayoutKind.Sequential)]
    private struct UnicodeName { public ushort Length, MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ObjectAttributes
    {
        public int Length;
        public IntPtr Root, Name;
        public uint Attributes;
        public IntPtr Security, QualityOfService;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IoStatus { public IntPtr Status, Information; }
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo
    {
        public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        public long LastWrite { get { return ((long)WriteHigh << 32) | WriteLow; } }
        public long Size { get { return ((long)SizeHigh << 32) | SizeLow; } }
        public long Index { get { return ((long)IndexHigh << 32) | IndexLow; } }
        public bool SameFile(FileInfo other) { return Volume == other.Volume && Index == other.Index; }
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct AttributeTag { public uint Attributes, Tag; }

    [DataContract]
    public sealed class Pin
    {
        [DataMember(IsRequired = true)] public int pid;
        [DataMember(IsRequired = true)] public string sessionFile;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr templateFile);
    [DllImport("ntdll.dll")]
    private static extern int NtOpenFile(out SafeFileHandle handle, uint access, ref ObjectAttributes attributes,
        out IoStatus status, uint share, uint options);
    [DllImport("ntdll.dll")]
    private static extern int RtlNtStatusToDosError(int status);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetDriveTypeW(string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern bool GetVolumeInformationByHandleW(SafeFileHandle file, IntPtr volumeName, uint volumeNameSize,
        IntPtr serial, IntPtr maxComponent, IntPtr flags, StringBuilder fileSystem, uint fileSystemSize);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, int size, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetFullPathNameW(string path, int size, StringBuilder fullPath, IntPtr filePart);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
    [DllImport("kernel32.dll", EntryPoint = "GetFileInformationByHandleEx", SetLastError = true)]
    private static extern bool GetAttributeTag(SafeFileHandle file, int type, out AttributeTag info, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int type, IntPtr buffer, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, int type, ref byte value, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(SafeFileHandle file, uint code, byte[] input, int inputSize,
        [Out] byte[] output, int outputSize, out int returned, IntPtr overlapped);
    [DllImport("wofutil.dll")]
    private static extern int WofSetFileDataLocation(SafeFileHandle file, uint provider, uint[] info, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeWaitHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(SafeWaitHandle handle, uint milliseconds);

    private SafeFileHandle agent;
    private string agentPath;
    private uint volume;
    private int unverifiedChanges;
    private int FileChanges { get { return changed + unverifiedChanges; } }
    private bool HasBudget { get { return FileChanges < FileLimit && changedBytes < ByteLimit; } }

    public static PiSessionStoragePass Run(string path)
    {
        var pass = new PiSessionStoragePass();
        try { pass.Scan(path); }
        catch (Exception) { pass.error++; }
        return pass;
    }

    private void Scan(string path)
    {
        string canonical;
        if (!TryLocalPath(path, out canonical) ||
            !String.Equals(path.Replace('/', '\\').TrimEnd('\\'), canonical.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) ||
            GetDriveTypeW(canonical.Substring(0, 3)) != 3)
        {
            skipped++;
            return;
        }

        using (SafeFileHandle root = CreateFileW(@"\\?\" + canonical.Substring(0, 3), ReadData | ReadAttributes,
            ShareReadWrite, IntPtr.Zero, 3, OpenReparsePoint | 0x02000000, IntPtr.Zero))
        {
            var fs = new StringBuilder(32);
            FileInfo rootInfo;
            if (!PlainDirectory(root, out rootInfo) ||
                !GetVolumeInformationByHandleW(root, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, fs, 32) ||
                fs.ToString() != "NTFS" || !String.Equals(FinalPath(root, 0), @"\\?\" + canonical.Substring(0, 3),
                    StringComparison.OrdinalIgnoreCase))
            {
                skipped++;
                return;
            }
            volume = rootInfo.Volume;
            string[] components = canonical.Length == 3 ? new string[0] : canonical.Substring(3).Split('\\');
            // A drive root is not an agent-owned directory.
            if (components.Length == 0) { skipped++; return; }
            var directories = new List<SafeFileHandle>();
            try
            {
                SafeFileHandle current = root;
                foreach (string component in components)
                {
                    int code;
                    current = OpenChild(current, component, ReadData | ReadAttributes, ShareReadWrite, out code);
                    directories.Add(current);
                    FileInfo info;
                    if (!PlainDirectory(current, out info) || info.Volume != volume) { skipped++; return; }
                }
                if (!String.Equals(FinalPath(current, 0), @"\\?\" + canonical, StringComparison.OrdinalIgnoreCase))
                {
                    skipped++;
                    return;
                }
                string identity = FinalPath(current, 1); // Volume GUID, independent of drive letter and case.
                if (identity == null) { skipped++; return; }
                string key;
                using (var sha = SHA256.Create())
                    key = BitConverter.ToString(sha.ComputeHash(Encoding.Unicode.GetBytes(identity.ToUpperInvariant()))).Replace("-", "");
                using (var mutex = new Mutex(false, @"Global\PiSessionStorage-" + key))
                {
                    bool acquired;
                    try { acquired = mutex.WaitOne(0); }
                    catch (AbandonedMutexException) { acquired = true; }
                    if (!acquired) { skipped++; return; }
                    try
                    {
                        agent = current;
                        agentPath = canonical;
                        CleanStalePins();
                        ScanTrees();
                    }
                    finally { mutex.ReleaseMutex(); }
                }
            }
            finally
            {
                for (int i = directories.Count - 1; i >= 0; i--) directories[i].Dispose();
            }
        }
    }

    private struct Candidate
    {
        public SafeFileHandle Parent;
        public string Path, Name;
    }

    private void ScanTrees()
    {
        using (IEnumerator<Candidate> main = MainCandidates().GetEnumerator())
        using (IEnumerator<Candidate> workers = WorkerCandidates().GetEnumerator())
        {
            // Alternate successful transitions, not attempted files. If one tree runs out,
            // the other can use the remaining budget without restarting either scan.
            bool moreMain = true, moreWorkers = true;
            // Check the byte budget only between files so oversized transcripts can still be tiered.
            while (HasBudget && (moreMain || moreWorkers))
            {
                if (moreMain) moreMain = ChangeNext(main, false);
                if (HasBudget && moreWorkers) moreWorkers = ChangeNext(workers, true);
            }
        }
    }

    private bool ChangeNext(IEnumerator<Candidate> tree, bool worker)
    {
        int before = FileChanges;
        while (tree.MoveNext())
        {
            Candidate file = tree.Current;
            TierFile(file.Parent, file.Path, file.Name, worker);
            if (FileChanges != before) return true;
        }
        return false;
    }

    private IEnumerable<Candidate> MainCandidates()
    {
        using (SafeFileHandle sessions = OpenDirectory(agent, "sessions"))
        {
            if (sessions == null) yield break;
            EnableInheritance(agent, "sessions", sessions);
            string path = Path.Combine(agentPath, "sessions");
            foreach (Entry entry in Entries(sessions))
            {
                if ((entry.Attributes & Directory) == 0)
                {
                    if (entry.Name.EndsWith(".jsonl", StringComparison.OrdinalIgnoreCase))
                        yield return new Candidate { Parent = sessions, Path = path, Name = entry.Name };
                    continue;
                }
                using (SafeFileHandle project = OpenDirectory(sessions, entry.Name))
                {
                    if (project == null) continue;
                    EnableInheritance(sessions, entry.Name, project);
                    string projectPath = Path.Combine(path, entry.Name);
                    foreach (Entry file in Entries(project))
                    {
                        if ((file.Attributes & Directory) == 0 && file.Name.EndsWith(".jsonl", StringComparison.OrdinalIgnoreCase))
                            yield return new Candidate { Parent = project, Path = projectPath, Name = file.Name };
                    }
                }
            }
        }
    }

    private IEnumerable<Candidate> WorkerCandidates()
    {
        using (SafeFileHandle workers = OpenDirectory(agent, "subagents"))
        {
            if (workers == null) yield break;
            EnableInheritance(agent, "subagents", workers);
            string path = Path.Combine(agentPath, "subagents");
            foreach (Entry parent in Entries(workers))
            {
                if ((parent.Attributes & Directory) == 0 || !IsParentHash(parent.Name)) continue;
                using (SafeFileHandle parentDir = OpenDirectory(workers, parent.Name))
                {
                    if (parentDir == null) continue;
                    EnableInheritance(workers, parent.Name, parentDir);
                    string parentPath = Path.Combine(path, parent.Name);
                    foreach (Entry child in Entries(parentDir))
                    {
                        Guid uuid;
                        if ((child.Attributes & Directory) == 0 || !Guid.TryParseExact(child.Name, "D", out uuid)) continue;
                        using (SafeFileHandle workerDir = OpenDirectory(parentDir, child.Name))
                        {
                            if (workerDir == null) continue;
                            EnableInheritance(parentDir, child.Name, workerDir);
                            yield return new Candidate { Parent = workerDir, Path = Path.Combine(parentPath, child.Name), Name = "session.jsonl" };
                        }
                    }
                }
            }
        }
    }

    private void TierFile(SafeFileHandle parent, string path, string name, bool worker)
    {
        try
        {
            string candidate = Path.Combine(path, name);
            int code;
            FileInfo original;
            int from, ntfs;
            using (SafeFileHandle inspect = OpenChild(parent, name, ReadAttributes, ShareAll, out code))
            {
                if (!FileState(inspect, out original, out from, out ntfs)) { CountSkip(code); return; }
                if (from == DesiredTier(original, worker)) { skipped++; return; }
            }
            if ((worker && WorkerLocked(parent, name)) || Pinned(candidate)) { skipped++; return; }
            using (SafeFileHandle file = OpenChild(parent, name, ReadWrite, ShareAll, out code))
            {
                FileInfo before;
                if (!FileState(file, out before, out from, out ntfs) || !before.SameFile(original) ||
                    (worker && WorkerLocked(parent, name)) || Pinned(candidate))
                {
                    CountSkip(code);
                    return;
                }
                // Validate the directory entry again after checking pins. The conversion is bound to
                // this handle, never to a path that could be redirected before the I/O control call.
                using (SafeFileHandle current = OpenChild(parent, name, ReadAttributes, ShareAll, out code))
                {
                    FileInfo live;
                    if (!FileState(current, out live, out from, out ntfs) || !live.SameFile(before) ||
                        live.LastWrite != before.LastWrite || live.Size != before.Size)
                    {
                        CountSkip(code);
                        return;
                    }
                    int to = DesiredTier(live, worker);
                    if (from == to) { skipped++; return; }
                    ChangeTier(file, live, from, ntfs, to);
                }
            }
        }
        catch (Exception) { error++; }
    }

    private void ChangeTier(SafeFileHandle file, FileInfo before, int from, int ntfs, int to)
    {
        // WOF can replace its backing directly, including on a natively compressed file.
        // Retaining native compression lets an ordinary write rehydrate to the hot tier.
        int failure = 0;
        if (to == Standard)
        {
            if (ntfs != 2) Control(file, SetCompression, new byte[] { 1, 0 }, null, out failure);
            if (failure == 0 && from >= 0) Control(file, DeleteBacking, null, null, out failure);
        }
        else
        {
            try
            {
                int hr = WofSetFileDataLocation(file, 2, new uint[] { (uint)to, 0 }, 8);
                if (hr < 0) failure = (hr & unchecked((int)0xFFFF0000)) == unchecked((int)0x80070000) ? hr & 0xFFFF : hr;
            }
            catch (DllNotFoundException) { failure = 50; }
            catch (EntryPointNotFoundException) { failure = 50; }
        }

        FileInfo after;
        int actual, actualNtfs;
        if (!FileState(file, out after, out actual, out actualNtfs))
        {
            unverifiedChanges++;
            error++;
            return;
        }
        bool didChange = from != actual || ntfs != actualNtfs;
        if (didChange)
        {
            changed++;
            changedBytes += before.Size;
        }
        if (actual == to) return;
        bool appended = after.LastWrite != before.LastWrite || after.Size != before.Size;
        if (didChange)
        {
            if (!appended) CountSkip(failure);
            return;
        }
        // A writer can unpack successful WOF backing before verification sees it.
        if (failure == 0 && appended) unverifiedChanges++;
        CountSkip(failure);
    }

    private bool FileState(SafeFileHandle file, out FileInfo info, out int tier, out int ntfs)
    {
        info = new FileInfo();
        tier = Unknown;
        ntfs = Unknown;
        AttributeTag tag;
        if (file.IsInvalid || !GetFileInformationByHandle(file, out info) || info.Volume != volume || info.Links != 1 ||
            !GetAttributeTag(file, AttributeTagInfo, out tag, 8) || ((info.Attributes | tag.Attributes) & (Directory | UnsafeAttributes)) != 0 ||
            ((tag.Attributes & Reparse) != 0 && tag.Tag != WofTag)) return false;
        var native = new byte[2];
        int code;
        if (Control(file, GetCompression, null, native, out code) != 2) return false;
        ntfs = BitConverter.ToUInt16(native, 0);
        var backing = new byte[32];
        int bytes = Control(file, GetBacking, null, backing, out code);
        if (bytes < 0)
        {
            if ((tag.Attributes & Reparse) != 0 || (code != 1 && code != 50 && code != 342)) return false;
            tier = ntfs == 2 ? Standard : Unknown;
            return true;
        }
        // WOF_EXTERNAL_INFO followed by FILE_PROVIDER_EXTERNAL_INFO_V0 or V1.
        if (bytes < 16 || BitConverter.ToUInt32(backing, 0) != 1 || BitConverter.ToUInt32(backing, 4) != 2) return false;
        uint version = BitConverter.ToUInt32(backing, 8);
        if ((version != 0 && version != 1) || (version == 1 && bytes < 20)) return false;
        tier = BitConverter.ToInt32(backing, 12);
        return tier >= 0 && tier <= 3;
    }

    private static int DesiredTier(FileInfo file, bool worker)
    {
        if (file.Size < 65536) return Standard;
        long age = DateTime.UtcNow.ToFileTimeUtc() - file.LastWrite;
        if (age >= TimeSpan.TicksPerDay * (worker ? 7 : 30)) return Lzx;
        if (age >= TimeSpan.TicksPerDay * (worker ? 1 : 7)) return Xpress16K;
        return age >= TimeSpan.TicksPerHour * (worker ? 1 : 24) ? Xpress4K : Standard;
    }

    private static bool WorkerLocked(SafeFileHandle parent, string name)
    {
        // The runner owns this lease. An abandoned or unreadable marker is not ours to recover.
        int code;
        using (SafeFileHandle marker = OpenChild(parent, name + ".lock", ReadAttributes, ShareAll, out code))
            return !marker.IsInvalid || !Missing(code);
    }

    private bool Pinned(string candidate)
    {
        int code;
        using (SafeFileHandle pins = OpenChild(agent, PinDirectory, ReadData | ReadAttributes, ShareAll, out code))
        {
            if (pins.IsInvalid) return !Missing(code);
            FileInfo directory;
            if (!PlainDirectory(pins, out directory) || directory.Volume != volume) return true;
            foreach (Entry entry in Entries(pins))
            {
                int pid;
                if (!TryPinPid(entry.Name, out pid) || !PossiblyAlive(pid)) continue;
                using (SafeFileHandle pin = OpenChild(pins, entry.Name, ReadData | ReadAttributes, ShareAll, out code))
                {
                    if (pin.IsInvalid) { if (Missing(code)) continue; return true; }
                    FileInfo info;
                    if (!PlainPin(pin, out info) || info.Size > 262144) return true;
                    if (info.Size == 0) continue; // Only complete pins are published; zero length is a release.
                    using (var stream = new FileStream(pin, FileAccess.Read))
                    {
                        Pin active;
                        try { active = (Pin)new DataContractJsonSerializer(typeof(Pin)).ReadObject(stream); }
                        catch (SerializationException) { return true; }
                        if (active == null || active.pid != pid || String.IsNullOrEmpty(active.sessionFile)) return true;
                        string local;
                        if (TryLocalPath(active.sessionFile, out local) && String.Equals(local, candidate, StringComparison.OrdinalIgnoreCase))
                            return true;
                    }
                }
            }
        }
        return false;
    }

    private void CleanStalePins()
    {
        int code;
        using (SafeFileHandle pins = OpenChild(agent, PinDirectory, ReadData | ReadAttributes, ShareReadWrite, out code))
        {
            FileInfo directory;
            if (!PlainDirectory(pins, out directory) || directory.Volume != volume) return;
            try
            {
                foreach (Entry entry in Entries(pins))
                {
                    int pid;
                    if (!TryPinPid(entry.Name, out pid) || (entry.Attributes & (Directory | Reparse | UnsafeAttributes)) != 0 ||
                        (entry.Size != 0 && PossiblyAlive(pid))) continue;
                    using (SafeFileHandle pin = OpenChild(pins, entry.Name, ReadAttributes | DeleteAccess, ShareAll, out code))
                    {
                        FileInfo info;
                        if (!PlainPin(pin, out info) || info.Index != entry.Index || (info.Size != 0 && PossiblyAlive(pid))) continue;
                        // FileDispositionInfo targets this exact opened entry, not a name checked earlier.
                        byte delete = 1;
                        SetFileInformationByHandle(pin, DispositionInfo, ref delete, 1);
                    }
                }
            }
            catch (IOException) { /* Cleanup is optional; candidate checks still fail safely. */ }
        }
    }

    private bool PlainPin(SafeFileHandle pin, out FileInfo info)
    {
        info = new FileInfo();
        AttributeTag tag;
        return !pin.IsInvalid && GetFileInformationByHandle(pin, out info) && info.Volume == volume && info.Links == 1 &&
            GetAttributeTag(pin, AttributeTagInfo, out tag, 8) &&
            ((info.Attributes | tag.Attributes) & (Directory | Reparse | UnsafeAttributes)) == 0;
    }

    private static bool TryPinPid(string name, out int pid)
    {
        pid = 0;
        int dash = name.IndexOf('-');
        Guid uuid;
        if (dash < 1 || dash > 10 || name.Length != dash + 42 || !name.EndsWith(".json", StringComparison.OrdinalIgnoreCase) ||
            !Guid.TryParseExact(name.Substring(dash + 1, 36), "D", out uuid)) return false;
        for (int i = 0; i < dash; i++) if (name[i] < '0' || name[i] > '9') return false;
        return Int32.TryParse(name.Substring(0, dash), out pid) && pid > 0;
    }

    private static bool PossiblyAlive(int pid)
    {
        using (SafeWaitHandle process = OpenProcess(Synchronize, false, pid))
        {
            if (process.IsInvalid) return Marshal.GetLastWin32Error() != 87;
            return WaitForSingleObject(process, 0) != 0;
        }
    }

    private SafeFileHandle OpenDirectory(SafeFileHandle parent, string name)
    {
        int code;
        SafeFileHandle child = OpenChild(parent, name, ReadData | ReadAttributes, ShareReadWrite, out code);
        FileInfo info;
        if (PlainDirectory(child, out info) && info.Volume == volume) return child;
        child.Dispose();
        if (!Missing(code)) CountSkip(code);
        return null;
    }

    private void EnableInheritance(SafeFileHandle parent, string name, SafeFileHandle directory)
    {
        var native = new byte[2];
        int code;
        if (Control(directory, GetCompression, null, native, out code) == 2 && BitConverter.ToUInt16(native, 0) == 2) return;
        using (SafeFileHandle write = OpenChild(parent, name, ReadWrite, ShareReadWrite, out code))
        {
            FileInfo was, now;
            if (!PlainDirectory(directory, out was) || !PlainDirectory(write, out now) || !now.SameFile(was))
            {
                CountSkip(code);
                return;
            }
            if (Control(write, SetCompression, new byte[] { 1, 0 }, null, out code) >= 0) directoriesChanged++;
            else CountSkip(code);
        }
    }

    private static bool PlainDirectory(SafeFileHandle handle, out FileInfo info)
    {
        info = new FileInfo();
        AttributeTag tag;
        return !handle.IsInvalid && GetFileInformationByHandle(handle, out info) && (info.Attributes & Directory) != 0 &&
            GetAttributeTag(handle, AttributeTagInfo, out tag, 8) && ((info.Attributes | tag.Attributes) & (UnsafeAttributes | Reparse)) == 0;
    }

    private struct Entry { public string Name; public uint Attributes; public long Size, Index; }

    private IEnumerable<Entry> Entries(SafeFileHandle directory)
    {
        const int size = 65536;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            while (GetFileInformationByHandleEx(directory, DirectoryInfo, buffer, size))
            {
                int offset = 0;
                while (true)
                {
                    // Offsets in FILE_ID_BOTH_DIR_INFO; FileName is not null-terminated.
                    int next = Marshal.ReadInt32(buffer, offset);
                    uint attributes = (uint)Marshal.ReadInt32(buffer, offset + 56);
                    int length = Marshal.ReadInt32(buffer, offset + 60);
                    if (length <= 0 || length % 2 != 0 || length > size - offset - 104)
                        throw new IOException();
                    string name = Marshal.PtrToStringUni(IntPtr.Add(buffer, offset + 104), length / 2);
                    if (name != "." && name != "..")
                        yield return new Entry {
                            Name = name, Attributes = attributes, Size = Marshal.ReadInt64(buffer, offset + 40),
                            Index = Marshal.ReadInt64(buffer, offset + 96)
                        };
                    if (next == 0) break;
                    if (next < 104 + length || next > size - offset - 104) throw new IOException();
                    offset += next;
                }
            }
            if (Marshal.GetLastWin32Error() != 18) throw new IOException(); // ERROR_NO_MORE_FILES
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    private static SafeFileHandle OpenChild(SafeFileHandle parent, string name, uint access, uint share, out int code)
    {
        // Relative NT opens do not resolve any intermediate components or follow the final reparse point.
        if (name.Length == 0 || name.Length > 255 || name == "." || name == ".." || name.IndexOfAny(new[] { '\\', '/', ':', '\0' }) >= 0)
        {
            code = 123;
            return new SafeFileHandle(IntPtr.Zero, true);
        }
        IntPtr text = Marshal.StringToHGlobalUni(name);
        IntPtr pointer = IntPtr.Zero;
        try
        {
            var unicode = new UnicodeName { Length = (ushort)(name.Length * 2), MaximumLength = (ushort)((name.Length + 1) * 2), Buffer = text };
            pointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeName)));
            Marshal.StructureToPtr(unicode, pointer, false);
            var attributes = new ObjectAttributes {
                Length = Marshal.SizeOf(typeof(ObjectAttributes)), Root = parent.DangerousGetHandle(), Name = pointer,
                Attributes = 0x40 // OBJ_CASE_INSENSITIVE
            };
            IoStatus status;
            SafeFileHandle file;
            int result = NtOpenFile(out file, access | Synchronize, ref attributes, out status, share,
                OpenReparsePoint | 0x20); // FILE_SYNCHRONOUS_IO_NONALERT
            code = result >= 0 ? 0 : RtlNtStatusToDosError(result);
            return file;
        }
        finally { Marshal.FreeHGlobal(pointer); Marshal.FreeHGlobal(text); }
    }

    private static bool TryLocalPath(string path, out string result)
    {
        result = null;
        if (String.IsNullOrEmpty(path) || path.Length < 3 || path.Length >= 32767 || path[1] != ':' ||
            (path[2] != '\\' && path[2] != '/') || path.IndexOf('\0') >= 0 || path.IndexOf(':', 2) >= 0 ||
            !((path[0] >= 'a' && path[0] <= 'z') || (path[0] >= 'A' && path[0] <= 'Z'))) return false;
        // Lexical normalization only: a pin cannot cause a filesystem lookup at an arbitrary path.
        var fullPath = new StringBuilder(path.Length + 1);
        uint length = GetFullPathNameW(path, fullPath.Capacity, fullPath, IntPtr.Zero);
        if (length < 3 || length >= fullPath.Capacity) return false;
        result = length == 3 ? fullPath.ToString() : fullPath.ToString().TrimEnd('\\');
        return true;
    }

    private static string FinalPath(SafeFileHandle handle, uint flags)
    {
        var path = new StringBuilder(32768);
        uint count = GetFinalPathNameByHandleW(handle, path, path.Capacity, flags);
        return count > 0 && count < path.Capacity ? path.ToString() : null;
    }

    private static bool IsParentHash(string name)
    {
        if (name.Length != 64) return false;
        foreach (char c in name)
            if (!Uri.IsHexDigit(c)) return false;
        return true;
    }

    private static int Control(SafeFileHandle file, uint operation, byte[] input, byte[] output, out int code)
    {
        int bytes;
        bool ok = DeviceIoControl(file, operation, input, input == null ? 0 : input.Length, output,
            output == null ? 0 : output.Length, out bytes, IntPtr.Zero);
        code = ok ? 0 : Marshal.GetLastWin32Error();
        return ok ? bytes : -1;
    }

    private static bool Missing(int code) { return code == 2 || code == 3; }

    private void CountSkip(int code)
    {
        // Busy, permission denied, unsupported, or no compression gain are routine exclusions.
        if (code == 0 || Missing(code) || code == 1 || code == 5 || code == 32 || code == 33 || code == 50 ||
            code == 87 || code == 170 || code == 335 || code == 344 || code == 496 || code == 618 ||
            code == 769 || code == 1224 || code == 4317) skipped++;
        else error++;
    }
}
'@
    $result = [PiSessionStoragePass]::Run($AgentDir)
} catch {
    $result = @{ changed = 0; changedBytes = 0; directoriesChanged = 0; skipped = 0; error = 1 }
}
$result | ConvertTo-Json -Compress
if ($result.error -ne 0) { exit 1 }
exit 0
