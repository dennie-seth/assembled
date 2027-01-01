# ComfyUI Setup (T-0070)

**Author:** Claude (Sonnet 5)
**Date:** 2026-08-02
**Host:** Windows 11 (not WSL — ComfyUI needs direct GPU access), RTX 3070 Ti
Laptop GPU, 8 GB VRAM, driver 581.57 / CUDA 13.0.

Installed and launched ComfyUI so the art pipeline's AssetAgent can drive it
over HTTP. See `docs/env-inventory.md` for the original probe that flagged
"no GPU passthrough in WSL" and "tight VRAM headroom". The tight VRAM still
applies. GPU access in WSL was not confirmed when ComfyUI was installed; since
12 August 2026 it is (see the update below). ComfyUI stays on the Windows host.

**Update 2026-08-12 — WSL GPU passthrough now confirmed working.** The
"no GPU passthrough in WSL" premise above was re-checked for T-0072's LoRA
training work and no longer holds: `nvidia-smi` inside WSL (Ubuntu-24.04)
sees the RTX 3070 Ti directly, and `torch.cuda.is_available()` is `True`
in a WSL-native venv (see `assets/src/lora/setup-training-env.sh` and
`docs/lora-training-env.md`). This doesn't move ComfyUI itself off the
Windows host — no reason to disturb a working generation setup — but it
does mean the **training** half of the pipeline (T-0072's `sdxl_train_network.py`
run) no longer needs a manual Windows step: it runs natively inside WSL,
reading the checkpoint from `/mnt/f/ComfyUI/models/checkpoints/` and
writing the trained LoRA back to the repo's `assets/final/lora/`. VRAM
headroom is still genuinely tight (see `docs/lora-training-env.md`'s smoke
test — training peaked at ~8.0/8.19 GB) — that part of the original flag
stands.

## Install

- Path: `F:\ComfyUI` (cloned from `https://github.com/comfyanonymous/ComfyUI`,
  commit `611f2a4e`).
- venv: `F:\ComfyUI\venv`, Python 3.12.1.
- PyTorch: `torch==2.5.1+cu121` (cu121 wheels; driver's CUDA 13.0 is
  backward-compatible). `torch.cuda.is_available()` → `True`, device
  `NVIDIA GeForce RTX 3070 Ti Laptop GPU`.
  - ComfyUI logs a warning that some fused/optimized CUDA kernels
    (`comfy_kitchen` backend) need cu130+ and fall back to eager — cosmetic,
    generation works fine on eager attention.
- `pip install -r requirements.txt` — clean, no errors.
- Checkpoint: `stabilityai/stable-diffusion-xl-base-1.0` →
  `models/checkpoints/sd_xl_base_1.0.safetensors`, 6,938,078,334 bytes,
  verified as a real safetensors file (binary header + JSON metadata, not an
  HTML error page). No login/license click-through was required for this
  repo.

## Launch

```
F:\ComfyUI\venv\Scripts\python.exe main.py --listen 0.0.0.0 --port 8188
```

Run from `F:\ComfyUI` as the working directory. Currently started via
`Start-Process` (PowerShell) detached, stdout/stderr logged to
`F:\ComfyUI\comfyui.log` / `comfyui.err.log`, PID recorded in
`F:\ComfyUI\comfyui.pid`. This does not survive a reboot — no service/task
was registered, since that would be a standing-configuration change outside
this task's scope. If persistence across reboots is wanted, wrap the above
command in a Scheduled Task or NSSM service as a follow-up.

## Reachability — from WSL, and the firewall fix it needed

- From Windows itself: `curl.exe http://127.0.0.1:8188/system_stats` → 200 JSON,
  confirms ComfyUI up, reports device `cuda:0 NVIDIA GeForce RTX 3070 Ti
  Laptop GPU`, `vram_total` 8589410304 bytes.
- When T-0070 was written (2 August 2026), before the firewall was changed: from WSL
  (`Ubuntu-24.04`) **both** `http://localhost:8188` and the WSL
  gateway IP (`http://172.18.192.1:8188`, from `ip route show default`)
  **timed out** — not "connection refused," a silent drop consistent with a
  firewall block rather than nothing listening.
- The root cause then was that Windows Firewall had two pre-existing **Block** rules
  (`Get-NetFirewallRule -DisplayName python.exe`) — inbound TCP and UDP,
  Public profile, program
  `$env:LOCALAPPDATA\Programs\Python\Python312\python.exe`, any
  remote address. The primary Ethernet adapter was on the Public profile.
  The TCP Block rule applies to the connection from WSL if the receiving
  interface uses that profile and the program matches. Windows-local loopback
  (127.0.0.1) worked.
- **The fix is two steps, both made by hand as admin on the Windows host (never by an agent).**
  The port rule alone is not enough: a matching Block rule beats an Allow rule, in whatever
  order the rules were made. (The UDP rule of the pair does not affect this HTTP connection.)
  1. **No Block rule may stop the connection.** In Windows PowerShell as admin, list every inbound
     Block rule in force that covers TCP. This changes nothing:
     ```powershell
     Get-NetFirewallRule -PolicyStore ActiveStore -Direction Inbound -Action Block -Enabled True |
       ForEach-Object {
         $port = $_ | Get-NetFirewallPortFilter
         [pscustomobject]@{
           DisplayName   = $_.DisplayName
           Profile       = $_.Profile
           Protocol      = $port.Protocol
           LocalPort     = $port.LocalPort
           RemoteAddress = ($_ | Get-NetFirewallAddressFilter).RemoteAddress
           Program       = ($_ | Get-NetFirewallApplicationFilter).Program
           Source        = $_.PolicyStoreSourceType
         }
       } | Where-Object Protocol -in "TCP", "Any" | Format-List
     ```
     If it ends without an error and prints nothing, or if its only error is that `Get-NetFirewallRule`
     itself found no matching objects, no inbound Block rule for TCP is in force: go on with step 2. After
     any other error, solve that first.

     If it prints rules, collect three facts while ComfyUI is running:
     ```powershell
     Get-Process -Id (Get-NetTCPConnection -State Listen -LocalPort 8188).OwningProcess | Select-Object Id, Path
     wsl.exe -d Ubuntu-24.04 -- ip -4 route get 1.1.1.1
     Get-NetConnectionProfile | Select-Object InterfaceAlias, NetworkCategory
     ```
     - The program that listens on the port: `Path` of the first command.
     - The address of WSL: what the second command shows after `src`. (After `via` it shows the gateway
       address, which is needed later. It sends nothing.)
     - The profile of the network that WSL comes in on: the third command, for the interface whose name
       contains `WSL`. On this PC it lists only `Ethernet`, which does not settle the profile for WSL. If
       you cannot establish it, do not disable a rule that is limited to a profile.

     A rule can be the one only if its `Program` is that program or `Any`, its `LocalPort` includes 8188
     or is `Any`, its `RemoteAddress` includes the address of WSL or is `Any`, and its `Profile` includes
     that profile or is `Any`. Find it in Windows Defender Firewall with Advanced Security (`wf.msc`), under
     Inbound Rules. Several rules can have the same name, so compare its properties with the list, and see
     that none of its other limits (local address, remote port, interface, service) excludes this connection.

     **Before you disable it, check what else it protects.** Its whole block ends, for every program, port
     and address it covers, and Allow rules that already exist may then take effect.
     - `Protocol` is `TCP`: the block ends for TCP. A separate UDP rule stays as it is, because ComfyUI
       uses TCP.
     - `Protocol` is `Any`: the block also ends for UDP and every other protocol. Check on your own whether
       that is acceptable.

     Only if it is the right rule and all of that is acceptable, choose Disable Rule for this one rule.
     Otherwise leave it on. A rule whose `Source` is `GroupPolicy` cannot be changed there.
  2. **The port rule, limited to ComfyUI's port.** First see whether it exists, and for which network:
     ```powershell
     Get-NetFirewallRule -DisplayName "ComfyUI 8188 (WSL)" | Format-List Enabled, Direction, Action, Profile
     Get-NetFirewallRule -DisplayName "ComfyUI 8188 (WSL)" | Get-NetFirewallPortFilter | Format-List Protocol, LocalPort
     Get-NetFirewallRule -DisplayName "ComfyUI 8188 (WSL)" | Get-NetFirewallAddressFilter | Format-List RemoteAddress
     wsl.exe -d Ubuntu-24.04 -- ip -4 route show dev eth0
     ```
     The last command shows the network of WSL, on the line with `scope link`: `172.18.192.0/20` on this PC
     (the rule shows it as `172.18.192.0/255.255.240.0`). If the rule exists and is enabled, inbound, Allow,
     TCP, port 8188 and for that network, leave it. If it is an Allow rule but differs, correct it in
     `wf.msc`. If it is a Block rule, stop and check it as in step 1. Only if there is no rule with that
     name, create it, with the network that WSL has now:
     ```powershell
     New-NetFirewallRule -DisplayName "ComfyUI 8188 (WSL)" -Direction Inbound -Protocol TCP -LocalPort 8188 -RemoteAddress 172.18.192.0/20 -Action Allow
     ```
     It lets that network reach port 8188. It does not narrow a wider Allow rule for the program.

  After that, re-verify while ComfyUI is running. Use the gateway address that
  `wsl.exe -d Ubuntu-24.04 -- ip -4 route get 1.1.1.1` shows after `via`:
  ```powershell
  wsl.exe -d Ubuntu-24.04 -- curl -fsS -m 15 http://172.18.192.1:8188/system_stats
  ```
  It works if ComfyUI's JSON comes back. An error or a timeout means that it does not.
  (Use the gateway IP, not `localhost`: this host is NAT-mode WSL networking, not mirrored, so `localhost`
  doesn't cross the boundary. The gateway IP and the network can change across WSL restarts. If they do,
  check the port rule's network again too.)

  **How this PC is set up:** on 31 December 2026 the two old `python.exe` rules, TCP and UDP, both stood on
  Allow, with the port rule beside them (read on the live machine). That is wider than the two steps above:
  on a Public network, the firewall lets TCP and UDP from any address in to every port of that `python.exe`.
  Whether something answers also depends on the address the program listens on.
- **AssetAgent base URL:** `http://127.0.0.1:8188` only from processes running on the Windows host.
  From WSL use `http://172.18.192.1:8188` (or whatever the current gateway IP is). WSL reaches
  ComfyUI this way today: see "Determinism" below (T-0322) and
  `tools/comfy-client/src/comfy_client/base_url.py`.

## VRAM baseline

- Idle (server up, checkpoint loaded, no generation yet): not separately
  captured — the file below is with checkpoint loaded but a completed
  generation, since the model is loaded lazily on first run.
- After one test generation (loaded + resident): `vram_total` 8589 MB,
  `vram_free` 5294 MB → **~3.3 GB used**, ~5.3 GB headroom. No `--lowvram`
  or `--medvram` needed for single SDXL 1024×1024 generations; plenty of
  room left for a LoRA (T-0072) on top, tight if running an audio model
  concurrently — matches the "VRAM headroom is tight" flag already in
  `docs/env-inventory.md` for that combined case.
- Test generation: minimal SDXL txt2img graph via the `/prompt` API
  (`CheckpointLoaderSimple` → `CLIPTextEncode` ×2 → `EmptyLatentImage`
  1024×1024 → `KSampler` 8 steps, euler/normal → `VAEDecode` → `SaveImage`),
  completed successfully in ~13.2s, wrote a 1.7 MB PNG to `F:\ComfyUI\output\`.
  No errors, no OOM.

## Bottom line for AssetAgent (T-0070 acceptance)

ComfyUI is installed, running, and generation-verified on the Windows host.
When T-0070 was written it was not reachable from WSL: the firewall blocked it, and the section
above records the diagnosis (history). It is reachable now, with both steps above done. The
AssetAgent, which lives in WSL, drives it over HTTP. Install, checkpoint, launch and local
generation were verified in T-0070.

## Determinism

The launcher itself and its host-verified provenance (byte-exact mirror, the
one-and-only-launch-path enumeration, the cross-restart reproducibility
result) live in
[`tools/board/ops/comfyui/README.md`](../tools/board/ops/comfyui/README.md) —
this section covers the incident, the regime tradeoff, and the checkable
drift guard; that README covers the launcher file itself.

### The incident

Before 2026-09-07, ComfyUI ran with no determinism flags at all
(`argv: ["main.py", "--listen", "0.0.0.0", "--port", "8188"]`). Without them,
ComfyUI 0.29.0 / PyTorch 2.5.1 fix cuDNN algorithm selection and global RNG
state **once per server process lifetime**, not per request — a workflow's
`seed` field pins output *within* one continuous ComfyUI server session, but
**not across a restart**. T-0317 round 9 proved this directly: two runs of
an identical recipe, one before and one after a `POST /free`, were
byte-identical within a session; T-0317 round 7 had already shown the same
recipe diverging across separate implementer sessions. See
[`docs/assets/evidence/T-0272/README.md`](assets/evidence/T-0272/README.md)
(rounds 7-9) for the full isolation. T-0272 and T-0317 together spent four
rounds on this before finding the real cause — round 6's attempt 39
produced the single best result either card ever got from the §24-e
dual-IPAdapter + ControlNet profile graph, and it could never be
reproduced, because the server session that produced it was gone.

### The fix is not "always turn determinism on"

The obvious fix — launch ComfyUI with `--deterministic` and
`CUBLAS_WORKSPACE_CONFIG=:4096:8` permanently — was tried against the one
real graph it was tested on, and **did not demonstrate any coherence
benefit** (`docs/assets/evidence/T-0272/README.md` rounds 10-12):

| Regime | Reproducible across a restart? | Ever produced a coherent §24-e frame? |
|---|---|---|
| `--deterministic` + `CUBLAS_WORKSPACE_CONFIG` (round 10) | yes (verified via a forced non-cached recompute) | no — 0/6 fresh seeds, horizontal-banding failure |
| `CUBLAS_WORKSPACE_CONFIG` only (round 11) | yes | no — 0/8 fresh seeds, circuit-abstraction failure |
| baseline, neither flag (rounds 1-8, and round 12's reroll) | no | attempt 39 only, once, in round 6 — round 12's own fresh 8-seed reroll under this exact regime found 0/8 |

Round 12's conclusion: four regimes sampled, and none of them reliably
reproduces a coherent frame from this particular graph — attempt 39 reads
as a rare draw from an inherently fragile graph (dual IP-Adapter +
ControlNet + two stacked LoRAs), not evidence that any one regime is
"correct." **"Determinism flags broke coherence" is not an established
finding** (T-0346): this graph's baseline coherence rate across earlier
rounds is roughly 1 in 40, and baseline itself scored 0/8 on round 12's
own fresh reroll — the same zero as both flagged regimes. A sample that
small landing on zero is indistinguishable from chance at that rate.
Forcing determinism did not help, but the evidence does not show it
actively hurt either; it just never produced anything to evaluate.

**The live regime is therefore not fixed** — it is whatever a human most
recently, deliberately decided, recorded in
[`tools/board/ops/comfyui-regime.json`](../tools/board/ops/comfyui-regime.json)
with the reasoning behind that decision. As of 2026-09-07 that is
**baseline** (neither flag), restored specifically so a coherent frame can
still be caught if the graph produces one again — see round 11's own
recommendation to "treat coherent output as something to catch and bank
when it appears... rather than something to reproduce on demand."

### Launch paths — enumerated, closed (2026-09-08)

- **`tools/board/ops/comfyui/start-comfyui.bat`** is now a **byte-exact
  mirror** of the real `F:\ComfyUI\start-comfyui.bat`
  (sha256 `ad10755ed76c037ed95c68c0c174f827c5a545cc23ad9b45647bd2ba8eb11053`,
  627 bytes), not a reconstruction. It was read directly from the host by
  an authorised operator session with Windows-host access, which no
  WSL-side or HTTP-only agent on this card has had. See
  [`tools/board/ops/comfyui/README.md`](../tools/board/ops/comfyui/README.md)
  for the full provenance, including the duplicate-instance guard, `cd /d`,
  and startup logging the earlier reconstruction was missing.
- **Every autostart mechanism on the host was enumerated the same day** —
  Task Scheduler, Startup-folder shortcuts (user + all-users), Windows
  services, and `Run`/`RunOnce` registry keys in both hives:

  | Mechanism | Present? |
  |---|---|
  | Scheduled Task `\ComfyUI Server` | **yes — the one and only launch path** |
  | Startup-folder shortcuts (user + all-users) | none |
  | Windows service | none |
  | `Run` / `RunOnce` registry keys (HKLM + HKCU) | none |

  The task's action is `F:\ComfyUI\start-comfyui.bat`, working directory
  `F:\ComfyUI`, on a **logon** trigger as user `<user>` (LogonType
  Interactive, RunLevel Limited). There is exactly one launch path, which
  is what makes the single mirrored file above a sufficient record — this
  is no longer an open gap. If a second launch path is ever added, this
  table is what to update.

### Making drift checkable

`tools/board/scripts/checkComfyUiRegime.js` (`npm run check:comfyui-regime`,
from `tools/board`) fetches the live server's `GET /system_stats` and
compares its `argv`'s `--deterministic` presence against
`tools/board/ops/comfyui-regime.json`. It deliberately does **not**
hardcode "`--deterministic` must be present" — per the table above, that
would be actively wrong whenever baseline is the correct, deliberately
chosen regime. It fails loudly on drift in **either** direction: someone
bare-relaunching back to baseline when determinism was wanted, or
`--deterministic` staying on for a graph (like §24-e) that needs baseline.
Confirmed live and reachable from this WSL box during T-0322 (`GET
http://172.18.192.1:8188/system_stats` returns 200; the WSL gateway IP may
differ — see "Reachability" above).

**Known gap: `CUBLAS_WORKSPACE_CONFIG` is not checkable this way at all.**
It is a launch-time environment variable, not a CLI argument, and never
appears anywhere in `/system_stats`'s response. Whoever changes the live
regime must update `comfyui-regime.json`'s `deterministic` field *and* the
launcher's env var by hand — the checker only proves `--deterministic`
stayed where it was declared to be, not `CUBLAS_WORKSPACE_CONFIG`. The only
way to indirectly confirm `CUBLAS_WORKSPACE_CONFIG` is actually live is the
reproducibility test below (a fixed-workspace-config regime is
reproducible; a non-fixed one usually isn't, though round 11/12 show that
signal is noisy on a fragile graph).

To wire this into an asset-generation preflight (refuse to render if the
live regime has drifted from what a card's own recipe expects), a
generator script can either shell out to this command and check its exit
code, or `import { evaluateRegime } from
"../../board/src/lib/comfyuiRegime.js"` directly and call it with its own
already-fetched `/system_stats` payload.

An hourly standing check also now exists as version-controlled ops config:
`tools/board/ops/check-comfyui-regime.sh` (a `flock`-guarded wrapper for
`npm run check:comfyui-regime`, logging to
`~/.local/state/check-comfyui-regime/check.log`) plus
`tools/board/ops/systemd/check-comfyui-regime.{service,timer}`, mirroring
`board-integrity-check.{py,timer}`'s existing pattern (see
`tools/board/ops/README.md`). The timer is **installed and enabled** (seen on the live machine on 31 December
2026, when it had run that day): the unit files are
`tools/board/ops/systemd/check-comfyui-regime.service` and
`tools/board/ops/systemd/check-comfyui-regime.timer`. Wiring unit files into
`~/.local/bin` / `~/.config/systemd/user` and `systemctl --user enable --now`
needs shell access that this repo's agents do not have; you can still run
`npm run check:comfyui-regime` by hand at any time.

### Cross-restart reproducibility — measured 2026-09-08, and it passes

T-0317 round 10 proved *within-session* reproducibility under
`--deterministic` (a non-cached recompute matched byte-for-byte) but named
its own gap explicitly: *"A cross-restart check remains untested and
belongs to a determinism-infra card, not this one."* This is that card, and
the check has now been run — by an authorised operator session with
Windows-host access, not by this repo's WSL-side agents, since it requires
restarting the live ComfyUI service (the board was confirmed idle first,
per T-0322's own "Do not restart while a card is generating" rule).

A minimal txt2img probe (SDXL base, 512×512, seed 424242, 8 steps, cfg 7.0,
euler/normal, fixed prompt) — deliberately not the fragile §24-e profile
graph, which the table above shows never reliably reproduces regardless of
regime — was run twice on the **baseline** launcher (no `--deterministic`,
no `CUBLAS_WORKSPACE_CONFIG`), with ComfyUI killed and relaunched through
the Scheduled Task's bat in between, so the two runs are genuinely separate
process lifetimes:

| Run | Server lifetime | prompt_id | Output bytes | SHA256 |
|---|---|---|---|---|
| 1 | A | `f51dd4f2…` | 194455 | `abe9f2e7a83c7261849ef7e7a9354e5b67200d54c524fe44211bf6e4c13822a4` |
| 2 | B (after restart) | `e750e5d9…` | 194455 | `abe9f2e7…22a4` — **identical** |

**Baseline ComfyUI is byte-reproducible across a restart, with no flags
set.** This falsifies the premise this card was originally written on:
determinism flags were never needed to buy cross-restart reproducibility
for an ordinary graph — baseline already had it. The regime table above
shows the flags bought byte-reproducibility on the §24-e graph, but not
coherence — and baseline itself did no better on a fresh reroll (0/8), so
that is not evidence the flags *caused* the incoherence; this graph's
coherence rate is simply low (roughly 1/40) under every regime measured.
The instability T-0272/T-0317 spent twelve rounds chasing is therefore
**a property of that graph, not of the server** — which is why the
remaining problem belongs to **T-0327**, not this card. Full provenance:
[`tools/board/ops/comfyui/README.md`](../tools/board/ops/comfyui/README.md).

The probe is deliberately not committed as an automated test: it needs a
live GPU host, a service restart, and ~30s per run, and asserts on a
specific checkpoint's weights. Re-derive it from the parameters above if it
ever needs repeating.

### Throughput cost

**Not applicable.** No determinism flags are adopted — the live regime is
baseline, per `comfyui-regime.json` — so there is no throughput cost to pay
or measure. This is a deliberate non-answer, not an unmeasured one:
fabricating an A/B benchmark for a regime that was never adopted would
misrepresent the decision above.

For the record, one rough data point exists from when `--deterministic`
*was tested* (never adopted), in `docs/assets/evidence/T-0272/README.md`:
round 9's baseline non-cached recompute (attempt 54) ran in `gpu_seconds`
54.1; round 10's `--deterministic` non-cached recompute (attempt 68) ran in
`gpu_seconds` 60.1 — roughly +11%, on different seeds and not a controlled
A/B. It played no part in the baseline decision above and is retained only
as a stray data point, not a cost that was ever paid.

## Thermal cooler gate (T-0422)

The T-0419 incident: a retry loop submitted ComfyUI work with the cooler
off. Per-job interruption caught the running job every time
(`POST /interrupt`, `POST /queue {"clear": true}`, `POST /free` all
returned 200) but the loop just resubmitted — by the time the board run
itself was cancelled, ComfyUI's history showed 39 jobs had run and the GPU
had climbed from 81 to 87°C. `ComfyUIClient.submit()`
(`tools/comfy-client/src/comfy_client/comfyui_client.py`) now refuses every
submission — including hand-built graphs that skip
`comfy_client.pipeline.generate()` entirely — unless the cooler-state file
says the cooler is on **and** a live `nvidia-smi` reading is a finite
number under the ceiling in `comfy_client.thermal_gate.TEMPERATURE_CEILING_C`.
See that module's docstring for the full policy (missing/malformed file,
multi-GPU, non-finite readings, timeout, etc.) and
`tools/comfy-client/tests/test_thermal_gate.py` / `test_comfyui_client.py`
for the tests.

**The one authoritative file** is `~/.local/share/assembled-board/cooler-state.json`
on whichever host runs the submitting process — **not** a path inside any
git checkout or task worktree. Round 1 of this card resolved the file
relative to the module's own `__file__`, so every board task worktree got
its own independent copy, each defaulting to ON: editing the file in one
checkout could never stop a submission running from another. There is now
exactly one file, outside every checkout, the same way
`tools/board/src/lib/db/connection.js`'s `DEFAULT_DB_PATH` roots `board.db`
out-of-repo — rooted there specifically so a `git pull`/checkout/new
worktree can never touch it. Override the location with the
`COOLER_STATE_PATH` env var (same pattern as that file's `BOARD_DB_PATH`);
an override pointing at a path that doesn't exist fails closed, naming the
path it tried.

**To flip it:** edit `"cooler"` in `~/.local/share/assembled-board/cooler-state.json`
to `"OFF"` (the only other accepted value is `"ON"` — anything else
refuses, it is not read as on). The change takes effect on the very next
`ComfyUIClient.submit()` call — no restart of ComfyUI, the board, or any
process is needed, since the gate reads the file fresh on every submission,
and resolves its location fresh on every call too (nothing caches a path or
a decision past client construction — flip it after a client already
exists and its next submission still sees the flip). There is deliberately
no bypass/force flag (see the card's "Do not" list): turning it back `"ON"`
is the only way to resume submissions.

**How the file comes to exist on a host:** nothing commits it (it lives
outside the repo on purpose), so it must be seeded once per host, before
the first submission after this card lands. On this development host it
was seeded ON on 2026-09-30 as part of the T-0422 round-2 fix (the cooler
is physically on). On a new host, create it once by hand with the same
shape as the committed example that used to live at
`tools/board/ops/cooler-state.json` before this round (now removed — see
git history at `9434490969d2` for its last committed content) --
`{"cooler": "ON", "decidedBy": ..., "decidedDate": ..., "reason": ...}` --
at `~/.local/share/assembled-board/cooler-state.json`. There is no
auto-create-on-first-read: an absent file fails closed (refuses every
submission) rather than silently defaulting to ON, the same discipline
round 1 applied to an explicit `"OFF"`.
