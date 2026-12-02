import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The scripts of deploy/windows are read here, not run (deploy-update-pwsh.test.ts runs the update and the way back
 * where a PowerShell is installed). What can be checked without running them is checked: the rules of Windows
 * PowerShell 5.1 that a script breaks silently on the server (a character outside ASCII, an operator of a newer
 * PowerShell, a program whose failure nobody looks at), that every message a script asks for exists and takes as
 * many values as it is given, that the commands printed to a person name scripts and parameters that exist, and
 * that the Node scripts they call know every option they are passed.
 */

const run = promisify(execFile);
const appDir = fileURLToPath(new URL("../../", import.meta.url));
const windowsDir = join(appDir, "deploy", "windows");
const deployDir = join(appDir, "deploy");

const read = (path: string): string => readFileSync(path, "utf8");
const scripts = readdirSync(windowsDir)
  .filter((name) => name.endsWith(".ps1"))
  .sort();
const source = Object.fromEntries(scripts.map((name) => [name, read(join(windowsDir, name))]));
const messages = JSON.parse(read(join(windowsDir, "messages.ru.json"))) as Record<string, string>;

/** A script without its comments and without the text of its strings: what is left is code. */
function codeOf(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (text.startsWith("<#", index)) {
      const end = text.indexOf("#>", index);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(index, stop).replace(/[^\n]/g, " ");
      index = stop;
    } else if (char === "#") {
      const end = text.indexOf("\n", index);
      const stop = end < 0 ? text.length : end;
      out += " ".repeat(stop - index);
      index = stop;
    } else if (char === "'") {
      let stop = index + 1;
      while (stop < text.length) {
        if (text[stop] === "'" && text[stop + 1] === "'") stop += 2;
        else if (text[stop] === "'") break;
        else stop += 1;
      }
      out += `'${"s".repeat(Math.max(0, stop - index - 1))}'`;
      index = stop + 1;
    } else if (char === '"') {
      let stop = index + 1;
      while (stop < text.length && text[stop] !== '"') stop += text[stop] === "`" ? 2 : 1;
      out += `"${"s".repeat(Math.max(0, stop - index - 1))}"`;
      index = stop + 1;
    } else {
      out += char;
      index += 1;
    }
  }
  return out;
}

/** The names of the parameters a script declares in its param( ) block. */
function parametersOf(name: string): string[] {
  const text = source[name]!;
  const start = text.indexOf("\nparam(");
  expect(start, `${name} has a param( ) block`).toBeGreaterThan(0);
  const block = text.slice(start, text.indexOf("\n)\n", start));
  return [...block.matchAll(/\$([A-Za-z]+)/g)].map((match) => match[1]!).filter((parameter) => parameter !== "true" && parameter !== "false");
}

/** The values a call of T is given after its key: the tokens up to the bracket that closes the call, or the line. */
function valuesAfter(text: string, from: number): number {
  let depth = 0;
  let count = 0;
  let inToken = false;
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\n") break;
    if (char === "'") {
      index = text.indexOf("'", index + 1);
      if (!inToken && depth === 0) count += 1;
      inToken = true;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") {
      if (!inToken && depth === 0) count += 1;
      inToken = true;
      depth += 1;
    } else if (char === ")" || char === "]" || char === "}") {
      if (depth === 0) break;
      depth -= 1;
    } else if (depth === 0 && /\s/.test(char)) {
      inToken = false;
    } else if (depth === 0 && !inToken) {
      // A parameter of the command the call is an argument of (Write-Host (T 'a') -ForegroundColor Red) ends it too.
      if (char === "-" || char === "|" || char === "+" || char === ";") break;
      count += 1;
      inToken = true;
    }
  }
  return count;
}

const placeholdersOf = (text: string): number[] => [...text.matchAll(/\{(\d+)\}/g)].map((match) => Number(match[1]));

describe("the PowerShell scripts of deploy/windows, read without running them", () => {
  it("there are the scripts the guide and the checks send people to", () => {
    expect(scripts).toEqual(["backup.ps1", "change-database-password.ps1", "common.ps1", "harden-database.ps1", "install.ps1", "protect-secrets.ps1", "restore.ps1", "schedule-backup.ps1", "update.ps1", "verify.ps1"]);
  });

  it.each(scripts)("%s keeps to what Windows PowerShell 5.1 reads", (name) => {
    const text = source[name]!;
    const code = codeOf(text);

    // Without a byte order mark PowerShell 5.1 reads a script in the code page of the machine: only ASCII is safe.
    const foreign = [...text].find((char) => char.charCodeAt(0) > 126 || (char.charCodeAt(0) < 32 && char !== "\n" && char !== "\t"));
    expect(foreign, `a character outside ASCII: ${JSON.stringify(foreign)}`).toBeUndefined();
    expect(text.startsWith("#Requires -Version 5.1\n")).toBe(true);
    expect(text).not.toContain("\r");

    // Operators that came with PowerShell 7.
    expect(code).not.toMatch(/&&|\|\|/);
    expect(code).not.toMatch(/\?\?|\?\.|\?\[/);
    expect(code, "a ternary operator").not.toMatch(/\s\?\s[^\n]*\s:\s/);
    // The error stream of a program must not be redirected: with $ErrorActionPreference = 'Stop', PowerShell 5.1
    // turns the first line a program writes there into an error that ends the script.
    expect(code).not.toMatch(/\d>(&\d|\$null|\s)/);
    expect(code).not.toMatch(/\*>/);
    // Not checked by anything that runs here, so it would only break on the server.
    expect(code).not.toMatch(/Set-StrictMode/i);
    // npm is npm.cmd; plain "npm" finds npm.ps1, which the default execution policy refuses.
    expect(code).not.toMatch(/(^|[\s(&])npm\s/m);
    // Variables PowerShell sets itself must not be assigned.
    expect(code).not.toMatch(/\$(args|input|host|error|event|home|pid|profile|pwd|matches|foreach|switch|sender|this|PSItem|MyInvocation|PSCommandPath|PSScriptRoot|ofs)\s*\+?=[^=]/i);

    // Every bracket that opens is closed.
    for (const [open, close] of [["(", ")"], ["{", "}"], ["[", "]"]] as const) {
      expect(code.split(open).length, `${open} and ${close}`).toBe(code.split(close).length);
    }

    if (name === "common.ps1") {
      expect(code).toMatch(/^\$ErrorActionPreference = 'sss[s]'$/m);
      expect(text).toContain("$ErrorActionPreference = 'Stop'");
    } else {
      // The common part (which stops on errors and knows the messages) is read first, and the body runs inside
      // Invoke-Main, which turns an error into one line in Russian and exit code 1.
      expect(text).toContain('\n. "$PSScriptRoot\\common.ps1"\n');
      expect(text).toMatch(/\nInvoke-Main \{\n/);
      expect(text).toMatch(/\n\[CmdletBinding\(\)\]\nparam\(\n/);
      expect(text).toMatch(/^#Requires -Version 5\.1\n<#\n\.SYNOPSIS\n/);
    }
  });

  it.each(scripts)("%s looks at the exit code of every program it starts", (name) => {
    const lines = codeOf(source[name]!).split("\n");
    const unchecked: string[] = [];
    lines.forEach((line, index) => {
      // A program started with the call operator; "& $Body" is a script block of PowerShell itself.
      if (!/(^|[\s(])&\s+(\$?[A-Za-z][\w.]*|\()/.test(line) || /&\s+\$Body\b/.test(line)) return;
      const next = lines.slice(index, index + 4).join("\n");
      if (!/\$LASTEXITCODE/.test(next)) unchecked.push(`${index + 1}: ${line.trim()}`);
    });
    expect(unchecked).toEqual([]);
  });

  it("every message a script asks for exists, takes the values it is given, and none is left over", () => {
    const used = new Set<string>();
    const problems: string[] = [];
    for (const name of scripts) {
      const text = source[name]!;
      for (const match of text.matchAll(/-HintKey '([^']+)'/g)) {
        used.add(match[1]!);
        if (placeholdersOf(messages[match[1]!] ?? "").length > 0) problems.push(`${name}: the hint ${match[1]} takes values`);
      }
      for (const match of text.matchAll(/(?<![\w-])T '([^']+)'/g)) {
        const key = match[1]!;
        used.add(key);
        const message = messages[key];
        if (message === undefined) {
          problems.push(`${name}: no message "${key}"`);
          continue;
        }
        const wanted = new Set(placeholdersOf(message)).size;
        const given = valuesAfter(text, match.index + match[0].length);
        if (wanted !== given) problems.push(`${name}: "${key}" takes ${wanted} value(s) and is given ${given}`);
      }
    }
    expect(problems).toEqual([]);
    expect(Object.keys(messages).filter((key) => !used.has(key))).toEqual([]);
  });

  it("the messages are Russian text that String.Format can fill", () => {
    for (const [key, message] of Object.entries(messages)) {
      expect(key).toMatch(/^[a-z]+\.[a-z-]+$/);
      expect(message.trim(), key).toBe(message);
      expect(message, key).toMatch(/[А-Яа-яЁё]/);
      // Placeholders are {0}, {1}... with none skipped; any other brace would make String.Format fail.
      const numbers = [...new Set(placeholdersOf(message))].sort((a, b) => a - b);
      expect(numbers, key).toEqual(numbers.map((_, index) => index));
      expect(message.replace(/\{\d+\}/g, ""), key).not.toMatch(/[{}]/);
      // The repository's rule for prose.
      expect(message, key).not.toContain("\u2014");
    }
  });

  it("every command printed for a person names a script that exists and parameters it has", () => {
    const texts: Record<string, string> = {
      "messages.ru.json": Object.values(messages).join("\n"),
      "checks.mjs": read(join(deployDir, "lib", "checks.mjs")).replaceAll("\\\\", "\\"),
      "safar.env.template": read(join(deployDir, "safar.env.template")),
      ...Object.fromEntries(scripts.map((name) => [name, source[name]!])),
    };
    for (const doc of readdirSync(join(appDir, "docs")).filter((name) => name.startsWith("deploy-windows"))) texts[doc] = read(join(appDir, "docs", doc));
    expect(Object.keys(texts)).toContain("deploy-windows.md");

    const problems: string[] = [];
    let commands = 0;
    for (const [where, text] of Object.entries(texts)) {
      for (const match of text.matchAll(/deploy\\windows\\([A-Za-z-]+\.ps1)([^\n`]*)/g)) {
        const script = match[1]!;
        if (!scripts.includes(script)) {
          problems.push(`${where}: there is no ${script}`);
          continue;
        }
        commands += 1;
        // Up to the end of the command: another command may follow on the same line, and in a script the string
        // that holds the command ends at its quote.
        const rest = match[2]!.split(where.endsWith(".ps1") ? /'/ : /[;|]|\s\(/)[0]!;
        const declared = parametersOf(script);
        for (const parameter of rest.matchAll(/(?<=\s)-([A-Za-z]+)/g)) {
          if (!declared.includes(parameter[1]!)) problems.push(`${where}: ${script} has no parameter -${parameter[1]}`);
        }
      }
      // A script named with no folder, in a sentence: it must exist too.
      for (const match of text.matchAll(/(?<![\w\\-])([a-z]+(?:-[a-z]+)*\.ps1)\b/g)) {
        if (!scripts.includes(match[1]!) && match[1] !== "npm.ps1") problems.push(`${where}: there is no ${match[1]}`);
      }
    }
    expect(problems).toEqual([]);
    expect(commands).toBeGreaterThan(30);

    // The command update.ps1 puts together for the way back is made of pieces: the pieces name real parameters.
    // The scripts are named with their full path, in quotes: the command works from any folder, and in a folder
    // whose name has a space.
    const update = source["update.ps1"]!;
    expect(update).toContain("$restoreCommand = 'powershell -ExecutionPolicy Bypass -File \"' + [IO.Path]::Combine($layout.App, 'deploy', 'windows', 'restore.ps1') + '\"'");
    expect(update).toContain("$updateCommand = 'cd \"' + $layout.App + '\"; git pull; powershell -ExecutionPolicy Bypass -File deploy\\windows\\update.ps1'");
    expect(update).toContain("$updateCommand + ' -Force'");
    expect(update.split("$restoreCommand + ' -From \"'").length).toBe(5);
    expect(update.split("'\" -Replace -Commit ' + $before").length).toBe(5);
    expect(update.split("$restoreCommand").length).toBe(7);
    expect(parametersOf("restore.ps1")).toEqual(expect.arrayContaining(["From", "Check", "Replace", "Commit", "Root", "Service"]));
    // It starts the newer copy of itself with parameters it has.
    const forward = /\$forward = @\(([^\n]*)\)/.exec(update)![1]!;
    for (const parameter of forward.matchAll(/'-([A-Za-z]+)'/g)) {
      if (["NoProfile", "ExecutionPolicy", "File"].includes(parameter[1]!)) continue;
      expect(parametersOf("update.ps1"), parameter[1]).toContain(parameter[1]);
    }
  });

  it("the Node scripts know every option and every question the PowerShell scripts pass them", () => {
    const programs = readdirSync(deployDir).filter((name) => name.endsWith(".mjs"));
    const known = new Set<string>();
    for (const program of programs) {
      for (const match of read(join(deployDir, program)).matchAll(/^\s+"?([a-z][a-z-]*)"?: \{ type: "(?:string|boolean)"/gm)) known.add(match[1]!);
    }
    expect(known.size).toBeGreaterThan(15);
    // Options of git, npm and node itself, which are not ours.
    const foreign = new Set(["env-file", "include", "name-only", "keep", "verify", "quiet", "short", "ff-only", "version", "config", "adapter"]);
    const passed = new Set<string>();
    for (const name of scripts) for (const match of source[name]!.matchAll(/'--([a-z][a-z-]*)(?:=[^']*)?'/g)) passed.add(match[1]!);
    expect([...passed].filter((option) => !foreign.has(option) && !known.has(option))).toEqual([]);
    expect([...passed]).toEqual(expect.arrayContaining(["settings", "default-folder", "label", "log", "status", "no-offsite", "convert", "new-password", "from", "check", "replace", "facts", "steps", "wait", "seconds", "port", "origin", "single-role"]));

    const state = read(join(deployDir, "state.mjs"));
    const questions = new Set<string>();
    for (const name of scripts) for (const match of source[name]!.matchAll(/-Question '([a-z-]+)'/g)) questions.add(match[1]!);
    expect([...questions].sort()).toEqual(["address", "applied", "backup-folder", "key-file", "ports", "split"]);
    for (const question of questions) expect(state).toContain(`case "${question}":`);

    // Every Node script a PowerShell script names is there.
    for (const name of scripts) for (const match of source[name]!.matchAll(/'([a-z-]+\.mjs)'/g)) expect(programs, `${name}: ${match[1]}`).toContain(match[1]);
  });

  it("the templates are filled completely by install.ps1, and the service definitions are well-formed", () => {
    const install = source["install.ps1"]!;
    for (const template of ["SafarApp.xml.template", "SafarProxy.xml.template", "Caddyfile.template"]) {
      const text = read(join(windowsDir, template));
      const wanted = [...new Set([...text.matchAll(/__([A-Z]+)__/g)].map((match) => match[1]!))].sort();
      const call = new RegExp(`-Template '${template.replaceAll(".", "\\.")}'[^\\n]*-Values @\\{([^}]*)\\}`).exec(install);
      expect(call, template).not.toBeNull();
      const given = [...call![1]!.matchAll(/([A-Z]+) = /g)].map((match) => match[1]!).sort();
      expect(given, template).toEqual(wanted);
      // Values go into XML escaped.
      if (template.endsWith(".xml.template")) expect(call![0]).toContain("-Xml");

      if (!template.endsWith(".xml.template")) continue;
      const open: string[] = [];
      for (const tag of text.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(\/?)([A-Za-z]+)((?:\s+[a-z]+="[^"<>]*")*)\s*(\/?)>/g)) {
        if (tag[4]) continue;
        if (tag[1]) expect(open.pop(), `${template}: </${tag[2]}>`).toBe(tag[2]);
        else open.push(tag[2]!);
      }
      expect(open, template).toEqual([]);
      expect(text.replace(/<!--[\s\S]*?-->/g, "").replace(/<\/?[A-Za-z]+(?:\s+[a-z]+="[^"<>]*")*\s*\/?>/g, ""), template).not.toMatch(/[<>&]/);
      expect(text).toContain("<id>__ID__</id>");
    }
    // The service reads the settings file only: the owner's connection is not for it.
    const service = read(join(windowsDir, "SafarApp.xml.template"));
    expect(service).toContain('<arguments>--env-file="__SETTINGS__" server/dist/main.js</arguments>');
    expect(service.replace(/<!--[\s\S]*?-->/g, "")).not.toMatch(/owner/i);
  });

  it("nothing that exists is dropped, replaced or restarted behind the owner's back", () => {
    const install = codeOf(source["install.ps1"]!);
    // install.ps1 never stops, restarts or removes a service, and removes only what it unpacked itself.
    expect(install).not.toMatch(/Stop-Service|Restart-Service|Remove-Service|sc\.exe|uninstall/i);
    expect([...source["install.ps1"]!.matchAll(/Remove-Item ([^\n]*)/g)].map((match) => match[1]!.trim())).toEqual([
      "-LiteralPath $partial -Force -ErrorAction SilentlyContinue",
      "Env:\\PGPASSWORD -ErrorAction SilentlyContinue }",
      "-LiteralPath $unpacked -Recurse -Force }",
      "-LiteralPath $unpacked -Recurse -Force",
      "-LiteralPath $zip -Force",
    ]);
    // A proxy is set up only in the last branch: no proxy service of ours, nobody on 80 or 443, a domain given.
    const proxy = install.slice(install.indexOf("if (-not $NoProxy)"));
    expect(proxy.indexOf("elseif ($listening.Count -gt 0)")).toBeGreaterThan(0);
    expect(proxy.indexOf("elseif ($listening.Count -gt 0)")).toBeLessThan(proxy.indexOf("Get-Download"));
    expect(proxy.indexOf("elseif (-not $Domain)")).toBeLessThan(proxy.indexOf("Get-Download"));
    // No script of this folder knows where another project's proxy lives.
    for (const name of scripts) expect(source[name]!, name).not.toMatch(/sklad|STRATEGYUP|kassa/i);
    // No fixed version folder of PostgreSQL anywhere.
    for (const name of scripts) expect(source[name]!, name).not.toMatch(/PostgreSQL\\\d+|postgresql-x64-\d+'/);

    // Only two scripts delete or reset anything in the file system besides their own temporary files.
    // ($mark is the note in node_modules that "npm ci" finished: it is taken away before the packages are.)
    const removing = scripts.filter((name) => /Remove-Item -LiteralPath (?!\$partial|\$unpacked|\$zip|\$facts|\$mark)/.test(source[name]!));
    expect(removing).toEqual([]);
    // The update: the database is asked while the service still runs, the version to go back to is written down
    // before anything is touched (only when no update wrote one), the copy is made before anything is built or
    // migrated, and the new version is written down only at the end.
    const update = source["update.ps1"]!;
    const order = [
      "$appliedBefore = Get-State -Layout $layout -Question 'applied'",
      "throw (T 'update.database-unreadable')",
      "if (-not (Get-WrittenCommit -Layout $layout)) { Write-Utf8File -Path $layout.StateFile -Text $before }",
      "$stage = 'stopping'",
      "$stage = 'stopped'",
      "'--label', 'before-update'",
      "$stage = 'building'",
      "-Arguments @('migrate') -AsOwner",
      "$stage = 'migrated'",
      "Write-Utf8File -Path $layout.StateFile -Text $target",
    ].map((piece) => update.indexOf(piece));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(update.split("Write-Utf8File -Path $layout.StateFile").length).toBe(3);
    // Going back uses a reset that refuses to lose local changes, never a hard one.
    for (const name of scripts) expect(source[name]!, name).not.toMatch(/reset',? '?--hard|clean -f|checkout -f/);
  });

  it("a service whose program fails is not left to Windows to start again while the code or the database is being changed", () => {
    // Windows starts a service again when its program ended by itself, and Stop-Service does not call that off.
    // Disabled first, stopped second; enabled again by the one function that starts it.
    const common = source["common.ps1"]!;
    const stop = common.slice(common.indexOf("function Stop-SafarService"), common.indexOf("function Enable-SafarService"));
    expect(stop.indexOf("Set-Service -Name $Name -StartupType Disabled")).toBeGreaterThan(0);
    expect(stop.indexOf("Set-Service -Name $Name -StartupType Disabled")).toBeLessThan(stop.indexOf("Stop-Service -Name $Name -Force"));
    const start = common.slice(common.indexOf("function Start-SafarService"), common.indexOf("function Show-ServiceLogTail"));
    expect(start).toContain("if ((Get-ServiceStartMode -Name $Name) -eq 'Disabled') { Enable-SafarService -Name $Name }");
    expect(common).toContain("Set-Service -Name $Name -StartupType Automatic");

    // update.ps1 and restore.ps1 start the service only that way, and hold it before they move the checkout.
    for (const name of ["update.ps1", "restore.ps1"]) {
      const code = codeOf(source[name]!);
      expect(code, name).not.toMatch(/(?<!-)\bStart-Service\b/);
      expect(code, name).toContain("Start-SafarService -Name $layout.Service");
      const reset = source[name]!.indexOf("'reset', '--keep'");
      const held = source[name]!.lastIndexOf("Stop-SafarService -Name $layout.Service", reset);
      expect(held, name).toBeGreaterThan(0);
    }
    // Where the database was changed the service is held too, and the last line says so.
    const update = source["update.ps1"]!;
    const changed = update.slice(update.indexOf("elseif ($databaseChanged) {"), update.indexOf("$outcome = T 'update.stopped-on-new-schema'"));
    expect(changed).toContain("Stop-SafarService -Name $layout.Service");
    expect(messages["update.stopped-on-new-schema"]).toMatch(/отключена/);
  });

  it("the way back from a changed database names the copy made before the first try, and restore.ps1 refuses any other", () => {
    const update = source["update.ps1"]!;
    // What the old version knows is read from git, not guessed from what this run applied.
    expect(update).toContain("$knownBefore = Get-KnownMigrations -Commit $before");
    expect(update).toContain("& git ls-tree --name-only ($Commit + ':server/migrations')");
    // The copy and the version it goes with are written down by the run that changed the database, and a later run
    // (whose own copy holds the changes already) reads them instead of naming its own copy.
    expect(update).toContain("if ($aheadAtStart) { $wayBackCopy = Get-WayBackCopy -Layout $layout -Commit $before }");
    expect(update).toContain("Write-Utf8File -Path ([IO.Path]::Combine($layout.Config, 'way-back.txt')) -Text ($before + [Environment]::NewLine + $copyPath + [Environment]::NewLine)");
    expect(update).toContain("Write-Host ('  ' + $restoreCommand + ' -From \"' + $wayBackCopy + '\" -Replace -Commit ' + $before)");
    const restore = source["restore.ps1"]!;
    expect(restore).toContain("$knownArgument = @('--known-migrations', ($names -join ','))");
    expect(restore).toContain("'--replace' @knownArgument");
  });

  it("the packages are installed again whenever npm ci is not known to have finished for this lock file", () => {
    const common = source["common.ps1"]!;
    const build = common.slice(common.indexOf("function Invoke-Build"), common.indexOf("function Invoke-AdminCli"));
    const order = ["Remove-Item -LiteralPath $mark -Force", "Invoke-Npm -Arguments @('ci', '--include=dev')", "Write-Utf8File -Path $mark -Text $lock", "Invoke-Npm -Arguments @('run', 'build')"].map((piece) => build.indexOf(piece));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(source["update.ps1"]!).toContain("$packagesChange = -not (Test-PackagesInstalled -Layout $layout)");
    expect(source["update.ps1"]!).toContain("Invoke-Build -Layout $layout -Install (-not (Test-PackagesInstalled -Layout $layout))");
    expect(source["restore.ps1"]!).toContain("if (-not (Test-PackagesInstalled -Layout $layout)) { $install = $true }");
  });

  it("going back to a version from before these scripts needs nothing of the newer checkout", () => {
    // update.ps1 and restore.ps1 move the checkout (git reset --keep). After that the Node scripts of deploy/ and
    // the messages may be gone: the address is asked before, the messages are read before, and the wait for the
    // application has a way that needs no file of the checkout.
    for (const name of ["update.ps1", "restore.ps1"]) {
      const text = source[name]!;
      const reset = text.indexOf("'reset', '--keep'");
      expect(reset, name).toBeGreaterThan(0);
      expect(text.indexOf("$address = Get-AppAddress -Layout $layout"), name).toBeGreaterThan(0);
      expect(text.indexOf("$address = Get-AppAddress -Layout $layout"), name).toBeLessThan(reset);
      const waits = [...text.matchAll(/Wait-Application ([^)\n]*)/g)].map((match) => match[1]!);
      expect(waits.length, name).toBeGreaterThan(0);
      for (const wait of waits) expect(wait, name).toContain("-Address $address");
      // Nothing of deploy/ is asked after the checkout moved, except by the functions that look first.
      // (In update.ps1 the reset is in the handling of a failure, which ends before the lines of a good update.)
      const good = text.indexOf("# The version that runs from now on");
      const after = text.slice(reset, good > reset ? good : undefined);
      expect(after, name).not.toMatch(/Get-State|Show-SafarChecks|Get-AppAddress/);
    }
    const common = source["common.ps1"]!;
    const wait = common.slice(common.indexOf("function Wait-Application"), common.indexOf("function Get-PostgresServiceName"));
    expect(wait).toContain("if (Test-Path -LiteralPath $program)");
    expect(wait).toContain("Invoke-RestMethod -Uri ($Address + '/api/health') -TimeoutSec 5");
    const main = common.slice(common.indexOf("function Invoke-Main"));
    expect(main.indexOf("$null = T 'common.error'")).toBeGreaterThan(0);
    expect(main.indexOf("$null = T 'common.error'")).toBeLessThan(main.indexOf("& $Body"));
    // The command "migrate" is run after a restore only by a version that has it.
    const restore = source["restore.ps1"]!;
    expect(restore).toContain("'ls-tree', '--name-only', $Commit, '--', 'server/src/admin/app-role.ts'");
    expect(restore).toContain("if ($knowsRoles -and (Test-Path");
    expect(existsSync(join(appDir, "server", "src", "admin", "app-role.ts"))).toBe(true);
  });

  it("the password of the database administrator typed for a restore is not handed to the build", () => {
    // npm ci and the build run the scripts of the packages: the password is taken out of the environment as soon
    // as the databases are swapped, before any of that starts.
    const restore = source["restore.ps1"]!;
    const swapped = restore.indexOf("'Restored the database from '");
    const forgotten = restore.indexOf("Remove-Item Env:\\PGPASSWORD", swapped);
    expect(swapped).toBeGreaterThan(0);
    expect(forgotten).toBeGreaterThan(swapped);
    expect(forgotten).toBeLessThan(restore.indexOf("Invoke-Build"));
    expect(forgotten).toBeLessThan(restore.indexOf("'migrate'"));
  });
});

describe("deploy/state.mjs: what the PowerShell scripts ask about the settings", () => {
  let folder: string;
  const ask = async (question: string, settings: string): Promise<string> => {
    const path = join(folder, `${question}.env`);
    await writeFile(path, settings);
    return (await run(process.execPath, [join(deployDir, "state.mjs"), question, "--settings", path])).stdout.trim();
  };
  const base = "DATABASE_URL=postgres://safar_app:secret@127.0.0.1:5433/safar\n";

  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "safar-state-"));
  });
  afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("the address the application answers on, its port and the port of the database", async () => {
    expect(await ask("address", `${base}HOST=127.0.0.1\r\nPORT=3100\r\n`)).toBe("http://127.0.0.1:3100");
    // A server that listens on every address is still asked on this machine; no PORT is the server's own default.
    expect(await ask("address", `${base}HOST=0.0.0.0\n`)).toBe("http://127.0.0.1:3000");
    expect(await ask("address", `${base}HOST=::1\nPORT=8080\n`)).toBe("http://[::1]:8080");
    expect(await ask("ports", `${base}PORT=3100\n`)).toBe("3100 5433");
  });

  it("the key file and the folder of the copies, or nothing when they are not set", async () => {
    expect(await ask("key-file", base)).toBe("");
    expect(await ask("key-file", `${base}GOOGLE_SERVICE_ACCOUNT_FILE=C:\\safar\\config\\google.json\n`)).toBe("C:\\safar\\config\\google.json");
    expect(await ask("backup-folder", base)).toBe("");
    expect(await ask("backup-folder", `${base}BACKUP_DIR=D:\\copies\\safar\n`)).toBe("D:\\copies\\safar");
  });

  it("a question it does not know is a usage error, and a missing settings file is said plainly", async () => {
    await expect(ask("nonsense", base)).rejects.toMatchObject({ code: 2 });
    await expect(run(process.execPath, [join(deployDir, "state.mjs"), "address", "--settings", join(folder, "missing.env")])).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/^Error: /) });
  });
});
