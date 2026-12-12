# Local Credne installation

From the repository root on Windows, run:

```shell
node credne/scripts/install-local.mjs
```

This runs `npm run build:offline` and `node credne/scripts/build.mjs`, then copies the Credne package into a staging directory beside the target. It checks the staged files and runs the staged CLI `--version --offline` before replacing the installed package. The default target is `%LOCALAPPDATA%\pi-node\current\node_modules\@neilhuang007\credne`; other systems must supply `--target <package-directory>`. If the build was already completed, run `node credne/scripts/install-local.mjs --skip-build` instead. Use `--target <package-directory>` to select another installation.

The script moves an existing Credne package to a uniquely named sibling backup and prints its path and the installed target. It leaves that backup in place for manual recovery. It does not replace the `credne` wrappers or Node runtime, touch the separate official Pi installation, or modify `~/.credne` (including accounts). If the final verification fails, it attempts to restore the old package; if a file is locked, it reports the backup location instead of killing a process or force-removing files. The `--version` checks do not make provider calls.
