// The stand-in for the Windows service of deploy-update-pwsh.test.ts: one program, started in the background the
// way WinSW starts the application, with a start type. standins.ps1 calls it.
//
//   node service.mjs <name|status|startmode|start|stop|set-automatic|set-manual|set-disabled> <state folder>
//
// <state folder>/service.json holds { name, executable, arguments, workingDirectory, logs, startMode, pid }.
import { spawn } from "node:child_process";
import { openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [action, state] = process.argv.slice(2);
const file = join(state, "service.json");
const service = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(service, null, 1));
const alive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    // A program that ended and was not collected yet is not running.
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch (error) {
    return error.code === "ENOENT" ? true : false;
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

switch (action) {
  case "name":
    console.log(service.name);
    break;
  case "status":
    console.log(alive(service.pid) ? "Running" : "Stopped");
    break;
  case "startmode":
    console.log(service.startMode);
    break;
  case "set-automatic":
  case "set-manual":
  case "set-disabled":
    service.startMode = { "set-automatic": "Auto", "set-manual": "Manual", "set-disabled": "Disabled" }[action];
    save();
    break;
  case "start": {
    if (alive(service.pid)) break;
    const out = openSync(join(service.logs, `${service.name}.out.log`), "a");
    const err = openSync(join(service.logs, `${service.name}.err.log`), "a");
    const child = spawn(service.executable, service.arguments, { cwd: service.workingDirectory, detached: true, stdio: ["ignore", out, err] });
    child.unref();
    service.pid = child.pid;
    save();
    break;
  }
  case "stop": {
    if (alive(service.pid)) {
      process.kill(service.pid, "SIGTERM");
      for (let waited = 0; waited < 50 && alive(service.pid); waited += 1) await sleep(100);
      if (alive(service.pid)) process.kill(service.pid, "SIGKILL");
    }
    service.pid = 0;
    save();
    break;
  }
  default:
    console.error(`service.mjs: no action "${action}"`);
    process.exit(2);
}
