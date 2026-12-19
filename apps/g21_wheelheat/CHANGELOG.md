# Heating Comfort changelog

## 0.6.3

- IHKA_G11 (G30/G11, index `0F21B0`): `ihka_g11.prg` has the same `D8DB` layout, window-heating values and climate-panel key table as IHKA_G05, and the same key-state positions in the `31 01 A126` reply (only the six trailing reserve bytes are missing). The Diagnostics tab now decodes the IHKA_G11 front seat levels (bytes 19/20) instead of showing *layout unknown*, and rear window / windscreen heating also runs on an IHKA_G11. IHKA_G09 and unknown variants stay skipped. Not yet tested on a G30.

## 0.6.2

- Seat-module heating (experimental SMFA/SMBF switches) now also runs with a **BDC_G11** body controller (G30 and related models, issue #28), not only with BDC_G05. The heating command goes to the FAS_G11/BFS_G11 seat module as before; the BDC only has to show that it is not the seat-heating path, which now accepts NRC 0x22 (BDC_G05) or NRC 0x31 (DID not supported). All other conditions stay: matching module index `0F21F0`, 2-circuit heating coded, live D714 checks before every write. Not yet tested on a G30.
- When an experimental seat switch is on but the seat is still skipped, the Comfort tab and the `SKIP` log line now name the missing condition (for example `SMFA: BDC variant … not verified`, `SMFA heating 1-circuit, needs 2-circuit`, `BDC E432 no reply, needs NRC 22/31`) instead of only `Seat module SMFA (read-only)`.
- Window heating safety: before the first button press of a drive the app reads the IHKA identification (`22 F150`) and only continues with IHKA_G05 (`0F2830`), the only variant whose `D8DB` status bytes and button codes are verified. IHKA_G09/G11 and unknown variants are skipped with a `WINDOW SKIP` line; an unreadable identification also blocks all presses. A busy diagnostic channel is retried and no longer counts as a failed read.
- IHKA_G11 `D8DB` decoding (seat levels in Diagnostics) is unchanged: its layout needs `ihka_g11.prg`.

## 0.6.0

- New: rear window and windscreen heating as AutoHeat options (default 6 and 3 minutes, both off until enabled). The app presses the climate panel's own buttons through the IHKA (`31 01 A126`, keys `0x02` HHS / `0x1A` HFS, press then release) and reads the state from `22 D8DB` bytes 5/6 (IHKA_G05.prg). The timer runs in the app; OFF is a second press. Presses only follow a fresh read that shows the opposite state, so the physical buttons keep working and an unknown state never toggles a heater. A window that is already ON or switched off by hand is left alone; a windscreen reported as not installed is skipped.

## 0.5.7

- Fix: a seat was given up after one reading. When the BDC reported the seat as already ON right before the first ON (log of 15 December: driver seat, 16 s after ignition), the app treated it as a manual setting, sent nothing and made no further attempt; the seat stayed cold. The app now logs `ALREADY ON?` with the raw reply, forces a fresh read at least 4 s later and sends ON if the seat is OFF by then. Only if the seat still reports ON is it left to the driver (`MANUAL ON`, with the raw reply).

## 0.5.6

- Fix: AutoHeat could never start after an `ENTRY_POINT` process start. The new-cycle and resume paths required `startReason === 'AUTOSTART'`, but the MGU also starts autostart apps with `ENTRY_POINT` (the runtime then opens the last entry itself, which is why the log showed `UI OPEN` one second after the process start). The start reason is now diagnostic only.
- Fix: a blocked ON no longer consumes a persisted vehicle OFF timestamp.
- New cycle evidence that does not need an observed OFF: a drive-ready heartbeat (persisted at most once a minute) compared with the MGU boot time (`os.uptime`). If the last drive-ready heartbeat lies before the MGU boot, the MGU was down for at least 2 minutes, and the MGU booted no more than 15 minutes before the first drive-ready signal, the parked time is measured from that heartbeat. Without uptime, an AUTOSTART process can use the same gap against its own start time.
- An OFF (Wohnen) that is first seen right after an MGU wake is measured from the last drive-ready heartbeat, not from the wake.
- An unknown cycle is re-evaluated every second. A new VehicleCondition event is no longer required.
- Same journey: an MGU or app restart during a drive, start-stop and readiness 12 → 10 do not start heating again. The original two-minute start window can still be resumed after a restart, without the AUTOSTART requirement.
- Diagnostics: a new *start conditions* view (Diagnostics → AutoHeat status → Start conditions) shows real values for service, enable switch, ignition, temperature, ECU, cycle state, evidence, missing evidence, MGU uptime, last OFF/ON, calculated OFF time, cycle ID, last confirmed heating, each heater and the final blocking reason. **Evaluate AutoHeat now** re-evaluates immediately and writes the full block to the log without bypassing any guard. Changes are logged as `START CONDITIONS` and `CYCLE CHECK` only when they change.
- Legacy and corrupt journals: invalid fields are discarded and reported, and timestamps in the future are ignored. A 0.5.5 journal with an observed OFF still works. The heartbeat-based evidence needs one drive with 0.5.6 first.

## 0.5.5

- Use the last observed vehicle OFF and a drive-ready report to assign an unattended startup to a new session. Resume an eligible existing session only within its original start window.
- Persist write reservations and readback confirmations separately for each heater. Retry transient failures with bounded delays and give manual changes precedence.
- Start the background service before RHMI settings and entry-point initialization finish. Add AutoHeat status and live-log filters.
