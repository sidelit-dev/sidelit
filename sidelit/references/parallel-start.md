# Starting several sessions at once

Independent sessions (e.g., a blind cross-lineage review) can start together in one shell command. Start at most ~4 at a time. `<skill>` is the folder holding `SKILL.md`, `<dir>` is the project folder, and `<file>` is the brief. Default permission is `write` (pass `--permission readonly` to restrict); omit `--model` to use each CLI's native default or `~/.sidelit/config.json`.

## Under a coordinator that reaps child processes (agy)

When `ANTIGRAVITY_AGENT` is set, `start` prints `keepRunning=true` and stays alive while its worker runs, so the shell loops below would block. Run each `start` as its own command instead, wait until it prints `next:`, leave it running in the background, then start the next one.

## POSIX shell (bash, zsh, Git Bash)

```bash
out="$(mktemp -d)"
node "<skill>/scripts/sidelit.mjs" start --agent codex --cwd "<dir>" --title "[Project] Review (Codex)" --prompt-file "<file>" >"$out/codex.out" 2>"$out/codex.err" &
codex=$!
node "<skill>/scripts/sidelit.mjs" start --agent agy --cwd "<dir>" --title "[Project] Review (agy)" --prompt-file "<file>" >"$out/agy.out" 2>"$out/agy.err" &
agy=$!
wait "$codex"; echo "codex exit=$?"
wait "$agy"; echo "agy exit=$?"
for name in codex agy; do echo "== $name"; cat "$out/$name.out" "$out/$name.err"; done
```

## PowerShell 5.1+

```powershell
$out = Join-Path $env:TEMP ("sidelit-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $out | Out-Null
$starts = [ordered]@{
  'codex' = '"<skill>/scripts/sidelit.mjs" start --agent codex --cwd "<dir>" --title "[Project] Review (Codex)" --prompt-file "<file>"'
  'agy'   = '"<skill>/scripts/sidelit.mjs" start --agent agy --cwd "<dir>" --title "[Project] Review (agy)" --prompt-file "<file>"'
}
$procs = [ordered]@{}
foreach ($name in $starts.Keys) {
  $procs[$name] = Start-Process -FilePath node -ArgumentList $starts[$name] -NoNewWindow -PassThru `
    -RedirectStandardOutput "$out\$name.out" -RedirectStandardError "$out\$name.err"
  $null = $procs[$name].Handle
}
$procs.Values | Wait-Process
foreach ($name in $starts.Keys) {
  "== $name exit=$($procs[$name].ExitCode)"
  Get-Content -Encoding UTF8 "$out\$name.out", "$out\$name.err"
}
```

Collect the printed `id=<id>` values and wait together:

```bash
node "<skill>/scripts/sidelit.mjs" wait <id1> <id2> --timeout 100
```
