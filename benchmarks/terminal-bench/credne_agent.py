"""Run Credne on the host and forward its Bash calls to Harbor's task environment."""

import asyncio
import json
import os
from pathlib import Path
from shlex import quote
from xml.etree import ElementTree

import yaml
from harbor.agents.base import BaseAgent
from harbor.agents.capabilities import AgentCapabilities
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext


class Credne(BaseAgent):
    capabilities = AgentCapabilities(skills=True)
    variant = "baseline"

    @staticmethod
    def name() -> str:
        return "credne"

    def version(self) -> str:
        return os.environ["TB_BUILD"][:12]

    async def setup(self, environment: BaseEnvironment) -> None:
        result = await environment.exec("pwd")
        self.cwd = (result.stdout or "").strip()
        if result.return_code or not self.cwd.startswith("/"):
            raise RuntimeError("Could not determine the task working directory")

    async def task_skills(self, environment: BaseEnvironment) -> list[dict[str, str]]:
        if not self.skills_dir or not await environment.is_dir(self.skills_dir):
            return []
        files = await environment.exec(
            f'for skill in {quote(self.skills_dir)}/*/SKILL.md; do '
            'if [ -f "$skill" ]; then printf "%s\\n" "$skill"; fi; done', timeout_sec=10
        )
        if files.return_code:
            raise RuntimeError("Could not list task skills")
        skills = []
        for path in sorted((files.stdout or "").splitlines()):
            result = await environment.exec(f"cat -- {quote(path)}", timeout_sec=10)
            lines = (result.stdout or "").splitlines()
            if result.return_code or not lines or lines[0] != "---":
                continue
            try:
                fields = yaml.safe_load("\n".join(lines[1:lines.index("---", 1)]))
            except (ValueError, yaml.YAMLError):
                continue
            if isinstance(fields, dict) and all(isinstance(fields.get(key), str) for key in ("name", "description")):
                skills.append(dict(name=fields["name"], description=fields["description"], location=path))
        return skills

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        if self.model_name != "openai/gpt-6.3-astra":
            raise ValueError("The Credne benchmark uses openai/gpt-6.3-astra")
        skills = await self.task_skills(environment)
        if skills:
            available = ElementTree.Element("available_skills")
            for fields in skills:
                skill = ElementTree.SubElement(available, "skill")
                for key, value in fields.items():
                    ElementTree.SubElement(skill, key).text = value
            instruction += "\n" + ElementTree.tostring(available, encoding="unicode")
        config = {
            "instruction": instruction,
            "model": self.model_name.split("/")[1],
            "cwd": self.cwd,
            "build": os.environ["TB_BUILD"],
            "provider": os.environ["TB_PROVIDER"],
            "variant": self.variant,
        }
        context.metadata = {
            "variant": config["variant"],
            "build": config["build"],
            "effort": "max",
            "provider": "subscription",
        }
        if self.skills_dir:
            context.metadata["skills"] = [skill["location"] for skill in skills]
        context.n_input_tokens = context.n_output_tokens = context.n_cache_tokens = 0
        stop = None
        requests = 0
        confirmed = 0
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        with (
            (self.logs_dir / "cli.log").open("w") as log,
            (self.logs_dir / "receipts.jsonl").open("wb") as trace,
        ):
            proc = await asyncio.create_subprocess_exec(
                os.environ["TB_NODE"],
                os.environ["TB_WORKER"],
                cwd=Path(__file__).resolve().parent,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=log,
                limit=16 * 1024 * 1024,
            )
            try:
                proc.stdin.write((json.dumps(config) + "\n").encode())
                await proc.stdin.drain()
                async for line in proc.stdout:
                    event = json.loads(line)
                    if event["type"] == "exec":
                        try:
                            result = await environment.exec(
                                event["command"], timeout_sec=event.get("timeout")
                            )
                            reply = {
                                "id": event["id"],
                                "exitCode": result.return_code,
                                "stdout": result.stdout or "",
                                "stderr": result.stderr or "",
                            }
                        except (TimeoutError, RuntimeError) as error:
                            timeout = event.get("timeout")
                            if isinstance(error, RuntimeError) and str(error) != f"Command timed out after {timeout} seconds":
                                raise
                            reply = {"id": event["id"], "error": f"timeout:{timeout}"}
                        proc.stdin.write((json.dumps(reply, ensure_ascii=False) + "\n").encode())
                        await proc.stdin.drain()
                        continue
                    trace.write(line)
                    trace.flush()
                    if event["type"] == "request":
                        requests += 1
                        context.metadata["systemHash"] = event["systemHash"]
                        context.metadata["systemBytes"] = event["systemBytes"]
                    elif event["type"] == "response" and event["status"] == 200 and event["pinned"]:
                        confirmed += 1
                    elif event["type"] == "assistant":
                        stop = event["stop"]
                        context.n_input_tokens += event["input"] + event["cacheRead"] + event["cacheWrite"]
                        context.n_cache_tokens += event["cacheRead"]
                        context.n_output_tokens += event["output"]
                code = await proc.wait()
                if code or stop != "stop" or not requests or not confirmed:
                    raise RuntimeError(
                        f"Credne ended with exit {code}, last status {stop}, {confirmed} verified responses. See agent/cli.log"
                    )
            finally:
                proc.stdin.close()
                if proc.returncode is None:
                    try:
                        await asyncio.wait_for(proc.wait(), 10)
                    except TimeoutError:
                        proc.kill()
                        await proc.wait()


class Greppi(Credne):
    variant = "greppi"

    @staticmethod
    def name() -> str:
        return "credne-greppi"
