# Xiaomi Multi-mode Gateway: Hacking and Connecting Third-party & Xiaomi Devices

中文: [README.md](README.md)

> **What this repo is**: a local hack for the **Xiaomi Smart Multi-mode Gateway (ZNDMWG03LM / `lumi.gateway.mgl03`, firmware 1.5.7_0001 tested)** that
> **takes over its BLE chip directly in C (BGAPI on `/dev/ttyS1`)** — so the gateway itself can
> **connect to / control third-party BLE devices** (demo: AIVI Smart Humidifier JS03, `mijia_ble_secure` encrypted handshake)
> and **Xiaomi devices** (BLE sensor broadcasts `MiBeacon v5` + WiFi devices over `miIO`).
>
> In one line: **the gateway becomes a programmable BLE + miIO box**. The humidifier / plug are just the **examples already working here**, not the only target.
>
> Status: **2026-12-28**. The old README (PC-era) is in [`docs/README-legacy.md`](docs/README-legacy.md) (history only).

---

## Contents

1. Gateway hack (ZNDMWG03LM / 1.5.7_0001)
2. **C direct BGAPI takeover (main line)**: principles, flow, code, build
3. **C direct vs btproxy**: comparison (pros + costs)
4. Third-party BLE devices (GATT)
5. Xiaomi devices (MiBeacon v5 / miIO)
6. Demo application in this repo (thresholds)
7. Repo layout, deployment, configuration
8. Measured data · pitfalls · limitations · security · history · license

---

## 1. Gateway hack (ZNDMWG03LM / 1.5.7_0001)

### 1.1 Open telnet

```
Button gesture on the gateway: press 5 times → then 2 × (6–7 quick presses) (green LED blinks) → telnet opens
telnet 192.168.3.34  →  admin / admin  →  root (UID 0)
```

Community method (see references in `humidifier/_ref-xiaomi-gateway3-readme.md`: Serrj / zvldz gist / AlexxIT). Telnet survives a reboot (`telnetd` line in `startup.sh` untouched).

### 1.2 Get the gateway `key`

```
cat /data/miio/device.conf        # contains key (and token)
```

- `miio/gw-getkey.js`: reads `device.conf` over telnet → writes `gateway-key.txt`, **prints only sha8, never the value**;
- `miio/gw-telnet.js`: read-only telnet client (masked output).

### 1.3 Firmware matrix

| Firmware | Required | Note |
|---|---|---|
| 1.5.0 – 1.5.4 | **token only** | integration fetches key automatically |
| **1.5.5 – 1.5.7** | **token + key** | what this repo uses (1.5.7_0001) |
| 1.5.5+ but factory-shipped ≤1.4.6 | key via button method | community click method |
| 1.5.5+ and never worked in HA | **UART only** | open the device |

- The old `set_ip_info` soft-hack is **closed on 1.5.5+**;
- References: `humidifier/_ref-xiaomi-gateway3-readme.md`, `humidifier/gateway-feasibility.md`.

### 1.4 Risks & rollback

- **10 button presses = factory reset** (loses pairing) — count carefully;
- Flashing custom firmware can brick the device; **not done here**;
- Back up `startup.sh` before editing (`startup.sh.bak-20261228-0218` exists);
- **Keep telnet on LAN only**.

---

## 2. C direct BGAPI takeover (main line)

> The gateway's BLE chip is Silicon Labs (SDK 2.13) on **`/dev/ttyS1`** (115200 8N1).
> Taking over BLE means **owning that UART** and speaking BGAPI frames (host side) / SLIP frames (chip side) — **done directly in C, no middleware**.

### 2.1 Principles

| Item | Detail |
|---|---|
| UART | `/dev/ttyS1`, **115200 8N1 raw**; **RTS/CTS enabled after CTS goes high** |
| host → chip | **raw** command frame: `[0x20 \| lenHi, lenLo, class, id, payload…]` |
| chip → host | **SLIP** frame (`0xC0` delim, `DB DC` / `DB DD` escapes) |
| Chip reset | **`reset_bt_target.sh 1`** (without it the chip doesn't boot → `serial open/hello failed`) |
| Suppress system BLE daemon | write **`/tmp/bt_dont_need_startup`** (`app_monitor` checks existence only; otherwise it brings `silabs_ncp_bt` back within 5 s and steals the UART) |
| 60 s `restore` trap | `sh /data/gw3-btproxy.sh restore` **deletes that flag** → must **`sleep 70`, rewrite flag, kill `silabs_ncp_bt` again** |
| Dependencies | **none** — static ELF; AES/CCM/SHA256/HKDF implemented locally |

### 2.2 One full cycle (key command flow)

```
1. scan: le_gap scan (LE 1M, extended, 20–75 s)
        → FE95 MiBeacon adv → AES-128-CCM decrypt with sensor bindkey → humidity / temperature
2. decide: thresholds (rh 55/60/63; temp 27/25) → target
3. if target != cur:
     - 30 s window: only after ≥1 humidifier adv (RSSI ≥ threshold) → le_gap_connect (addr_type=0)
     - on connect → CCCD subscribe (write 4 B 01 00 00 00 to 0x0016/0x0019/0x0022/0x0025/0x0028)
     - 19-step mijia_ble_secure handshake (HKDF/HMAC-SHA256; WWR write 0x0015 / 0x0018 — no waiting for response 83)
     - read 4.1 (workmode; business result via 0x0024 1 Hz notify snapshot)
     - write 4.1 (business write sent twice, ~14 ms apart; ack on 0x0021)
     - read back ≤90 s (observed == target → success)
     - disconnect; then sleep poll_sec (default 90 s)
4. temperature branch: miIO UDP 54321 get_properties (siid 2 piid 1) → set_properties (idempotent) → read back 0.4 s later
5. log to /var/log/humidctl.log (never prints keys)
```

**Code layout (`gateway/humidctl/`)**

| File | Role |
|---|---|
| `src/bgapi.c/h` | UART init, raw command frames / SLIP event I/O |
| `src/mibeacon.c/h` | FE95 → frame → AES-128-CCM → TLV (0x1004 temp / 0x1006 humidity / 0x100A battery) |
| `src/mible.c/h` | `le_gap_connect` / GATT discover & read/write / 19-step handshake / business frames / 4.1 r/w / 4.7 time sync |
| `src/miio.c/h` | miIO UDP 54321: hello, pack/unpack, get/set_properties, plug policy |
| `src/crypto.c/h` | AES-128 (ECB/CCM), SHA-256, HMAC, HKDF — self-contained |
| `src/humidctl_bg.c` | subcommands (`scan` / `read41` / `write41` / `run`) + config + loop + logging |
| `test/` | `test_crypto` / `test_mibeacon` / `test_miio` / `test_plugpolicy` / `test_state` / `test_ccm20` … |

**Subcommands**

```
humidctl scan   [--conf C] [sec=90]    scan + decrypt MiBeacon only (no connect)
humidctl read41 [--conf C]             connect → handshake → read 4.1 (read-only)
humidctl write41 <0..5> [--conf C]     read before → write 4.1 → read back ≤90 s → WRITE41 ok=1 target=… observed=…
humidctl run    [--conf C]             daemon main loop (production)
```

### 2.3 Build (cross-compile on PC, zig 0.13.0)

```bat
toolchains\zig-windows-x86_64-0.13.0\zig.exe cc -target mipsel-linux-musl -O2 -static -s ^
  -o humidctl.exe src\humidctl_bg.c src\bgapi.c src\mibeacon.c src\mible.c src\crypto.c
```

- `-target` must be **`mipsel-linux-musl`** (`-musleabi` → libc not found); output ≈ **109 KB**, mips32 LE static ELF;
- Host unit tests (gcc): `gcc -O2 -o test\test_crypto.exe test\test_crypto.c src\crypto.c && test\test_crypto.exe`;
- More details: [`gateway/humidctl/README.md`](gateway/humidctl/README.md).

---

## 3. C direct vs btproxy

btproxy (Go, ESPHome BLE Proxy) exposes an **ESPHome API (:6053)** to HA / XiaomiGateway3 clients.
`humidctl` is **C talking to `/dev/ttyS1` (BGAPI) directly**, with no network service layer.

| Dimension | **C direct (humidctl)** | **btproxy (Go)** |
|---|---|---|
| Memory (measured) | **VmRSS 224 kB** (scan 144 kB / read41 176 kB) | VmRSS **3.6–5.3 MB** (measured 5,264 kB) |
| Binary | **~109 KB** (another measurement 129 KB) | needs Go runtime / larger |
| Extra processes | **none** (can also stop `silabs_ncp_bt`: saves 2.6 MB more) | still keeps `silabs_ncp_bt` 2.6 MB |
| Dependencies | **none**: no ESPHome server, no HA, no PC, no Go runtime, no network service | needs a client (HA / ESPHome / custom) on :6053 |
| Connection usage | **connect only when needed**, disconnect after; no BLE slot held at idle | long-running service |
| Control | single process, fully under your control, freely modifiable | constrained by ESPHome protocol |
| Device scope | **any BLE GATT device** via BGAPI GATT commands, not just Mijia | generic BLE proxy (GATT pass-through) |
| Ecosystem | you write scripts/daemon | **great ecosystem** (HA / XiaomiGateway3 / dbuezas BTProxy) |
| Costs / cons | **high effort**: implement BGAPI decode, SLIP, GATT client, 19-step handshake, MiBeacon decrypt, miIO yourself; **fewer features**: not a generic HA proxy; **debug via logs only**; **coupled to the chip** (`/dev/ttyS1`), firmware/OS updates may break | needs HA etc.; heavier memory; more layers |
| Best for | **local autonomy** on a tiny gateway, very tight resources, a few fixed device types | Home Assistant users / generic BLE gateway |

---

## 4. Third-party BLE devices (GATT)

### 4.1 Mijia third-party BLE device — `mijia_ble_secure` (implemented here)

Example: **AIVI Smart Humidifier JS03** (`szxzh.humidifier.js03`, MAC `FF:FF:7B:02:1C:F2`, BLE-only, no WiFi).

```
le_gap_connect (addr_type=0)
  → 19-step mijia_ble_secure handshake (HKDF / HMAC-SHA256 / AES-128-CCM; WWR write 0x0015 / 0x0018)
  → business frames: write 0x0021, receive 0x0024 (CCM appKey/devKey, separate ccm/plain counters)
  → read 4.1 (workmode via 0x0024 1 Hz notify snapshot)
  → write 4.1 → read back (≤90 s, observed==target)
  → time sync 4.7 (must be the first write in the session)
  → disconnect
```

Key points (generic for any `mijia_ble_secure` device):
- CCCD subscribe writes **4 B `01 00 00 00`** to `0x0016/0x0019/0x0022/0x0025/0x0028`;
- business writes are **sent twice** (~14 ms); `ch0021` replying `01 01`/`01 00` is **normal** — results arrive on `0x0024`;
- frame header `01 00 | seq (2B, 0/1/2 per session) | CCM ciphertext | tag4`; plaintext TLV carries opcode/counter/flag/count/siid/piid/len/type/value;
- `4.7` time sync must be the first write.

Reference JS: `ble/secure/`; production C: `gateway/humidctl/src/mible.c`.

### 4.2 Any generic BLE GATT device

`humidctl` uses BGAPI GAP/GATT commands: `le_gap_connect` → `gatt_discover` → `gatt_read` / `gatt_write` / `gatt_subscribe`.
- Characteristic property bitmap: `READ 0x02 / WRITE_NO_RSP 0x04 / WRITE 0x08 / NOTIFY 0x10 / INDICATE 0x20`;
- **WWR (`response=false`) does not wait for response 83** (waiting wastes timeout);
- Connection window: devices sleep (broadcast burst then 17–24 s sleep, sometimes 60 s of silence) → connect within <1 s of an advertisement; on failure (`0x208` HCI Connection Timeout) wait for the next window, **never block forever**;
- `addr_type=0` (all successful connections in testing).

For the btproxy route this is the ESPHome GATT interface (`ble/gw3-bridge/`).

---

## 5. Xiaomi devices

### 5.1 BLE sensors: `MiBeacon v5` broadcast + `bindkey`

- Broadcast contains **FE95 service data** (`fc / product_id / counter / mac …`), decrypted with the device **`beaconkey` (16 B = 32 hex)** using **AES-128-CCM** (`mibeacon.c`);
- TLV: `0x1004` temperature (i16/10) · `0x1006` humidity (u16/10) · `0x100A` battery;
- Measured: `miaomiaoce.sensor_ht.t2` (`A4:C1:38:1A:C5:73`) → `hum=51.4 temp=22.5` in 20 s (24/24 frames);
- **`beaconkey` ≠ `token`**: `beaconkey` is 32 hex (16 B AES key), `token` is 24 hex (12 B).

### 5.2 WiFi devices: `miIO` UDP 54321

- Header 16 B (magic `0x2131` / len / did / stamp) | checksum 16 B = `MD5(hdr || token || ciphertext)` | **AES-128-CBC** ciphertext;
  `key = MD5(token)`, `iv = MD5(key || token)`, PKCS7(16), plaintext JSON + `0x00`; hello = `21 31 00 20` + 28×`0xFF`;
- Business: **miot** `get_properties` / `set_properties` addressed by `siid`/`piid`;
  e.g. Plug 4 (`xiaomi.plug.04`, `192.168.3.35`, did `2278517622`): **`siid=2 piid=1` = `on`**;
- Writes are idempotent `set_properties`, read back 0.4 s later; min gap `plug_gap_sec` (default 60 s).

Code: `gateway/humidctl/src/miio.c` + `test/test_miio.c`.

---

## 6. Demo application in this repo

> A closed loop built from the two capabilities above — an **example**, not a gateway limitation.

| Input | Rule | Output |
|---|---|---|
| Humidity `rh` | `<55 → 3` / `55–60 → 2` / `60–63 hold` / `≥63 → 0` (`downHyst=2`, `cur>2` and `rh<57` holds; stepwise one gear at a time) | humidifier `4.1 workmode` |
| Temperature `t` | `>27 → off` / `<25 → on` / `25–27 hold` | plug `siid=2 piid=1` |

- Devices are only connected when `target != cur`; `cur` persisted in `/data/humidctl.state` (atomic write);
- After a manual gear change in the Mi Home App, the daemon keeps old `cur` until the next trigger — it then **reads 4.1 first and re-decides** (never blind-writes).

---

## 7. Layout · deployment · configuration

### 7.1 Repo layout

```
gateway/humidctl/      ★ gateway-local C daemon (BGAPI direct): src/ test/ README.md autostart-install.md humidctl.conf.example
gateway/btproxy/       old Go btproxy sources (ESPHome API route, archived)
gateway/*.js           old gateway probes (ble-env*.js / gw3-lifecycle.js; telnet self-heal)
ble/secure/            mijia_ble_secure JS reference + capture-aligned docs + unit tests
ble/gw3-bridge/        ESPHome BLE API bridge (frame codec + GATT client)
miio/                  miIO protocol, cloud login (mihome_auth.js), gateway key (gw-getkey.js / gw-telnet.js), device notes
humidifier/            device spec summaries & probes (AIVI JS03, plug4, gateway; community references)
lib/ + controller.js   legacy PC JS controller (fallback/debug)
test/                  PC-side JS unit tests
docs/README-legacy.md  old README (PC-era, history)
```

### 7.2 Deployment (gateway)

```
/data/humidctl                     109,368 B  (mips32 LE static ELF)
/data/humidctl.conf                chmod 600 (sensor_bindkey / humidifier_token / plug_token)
/data/humidctl.state               auto-generated cur=<0..5>
/data/scripts/startup.sh           appended block (below)
/data/scripts/startup.sh.bak-…     original backup
```

**`startup.sh` appended block** (before `exit 0`; keep original `telnetd` / btproxy restore lines):

```sh
echo bgapi > /tmp/bt_dont_need_startup
killall silabs_ncp_bt 2>/dev/null
sleep 2
killall -9 silabs_ncp_bt 2>/dev/null
( sleep 70; echo bgapi > /tmp/bt_dont_need_startup; killall silabs_ncp_bt 2>/dev/null; sleep 1; killall -9 silabs_ncp_bt 2>/dev/null; echo "HCBOOT3 at $(date)" >> /var/log/humidctl.log; reset_bt_target.sh 1 >> /var/log/humidctl.log 2>&1; sleep 4; /data/humidctl run --conf /data/humidctl.conf >> /var/log/humidctl.log 2>&1 ) &
exit 0
```

**Why this order (three traps)**
1. Must `reset_bt_target.sh 1`: otherwise the chip doesn't boot → `serial open/hello failed`;
2. **At 60 s `sh /data/gw3-btproxy.sh restore` deletes `/tmp/bt_dont_need_startup`** → `app_monitor` brings `silabs_ncp_bt` back to grab `ttyS1` → must **`sleep 70`, rewrite flag, kill silabs again**;
3. Order: flag → kill silabs → wait 70 s (past restore) → flag + kill again → reset → sleep 4 → humidctl run.

**Rollback**

```sh
killall humidctl
cp /data/scripts/startup.sh.bak-20261228-0218 /data/scripts/startup.sh
sh /data/gw3-btproxy.sh on     # writes mode=proxy and starts btproxy
```

See [`gateway/humidctl/autostart-install.md`](gateway/humidctl/autostart-install.md).

### 7.3 Configuration: `humidctl.conf` (template: `gateway/humidctl/humidctl.conf.example`)

| Key | Meaning |
|---|---|
| `serial` | gateway BLE UART (default `/dev/ttyS1`) |
| `sensor_mac` | BLE temp/humidity sensor MAC (`A4:C1:38:1A:C5:73`) |
| `sensor_bindkey` | **32 hex (16 B)** beaconkey for MiBeacon v5 decryption (placeholder; real value from Mi cloud `blt_get_beaconkey`) |
| `humidifier_mac` | humidifier MAC (`FF:FF:7B:02:1C:F2`) |
| `humidifier_token` | **24 hex (12 B)** token for `mijia_ble_secure` (placeholder) |
| `rh_low` / `rh_high` / `rh_stop` | 55 / 60 / 63 |
| `poll_sec` | main loop period (default 90 s) |
| `plug_ip` / `plug_did` / `plug_token` | plug4 (`plug_token` **32 hex**, placeholder) |
| `plug_siid` / `plug_piid` | 2 / 1 |
| `temp_off` / `temp_on` | 27 / 25 (°C) |
| `plug_gap_sec` | default 60 s |
| `log` | default `/var/log/humidctl.log` |

> **Never commit real `sensor_bindkey` / `humidifier_token` / `plug_token`.** Real values come from `miio/mihome_auth.js` (Mi cloud → `tokens.json`, fields `token` / `beaconkey`) or from app captures.
> Keep `/data/humidctl.conf` `chmod 600`. **Tokens change after re-pairing.**

---

## 8. Measured data · pitfalls · limitations · security · history · license

### Measured data (2026-12-27/28, on the gateway)

| Item | Result |
|---|---|
| Gateway | `lumi.gateway.mgl03`, firmware **1.5.7_0001**, `192.168.3.34`, BLE MAC `64:90:C1:78:DA:1B` |
| Scan | 20 s **422 adv / 10 distinct devices**; humidifier 3× (≈−91 dBm), sensor 15× |
| MiBeacon | `hum=51.4 temp=22.5`, 20 s, `target_advs=24 decoded=24` |
| Handshake + read 4.1 | `connected conn=1 → login ok → READ41 workmode=2` (<1 s after adv window) |
| Write 4.1 | `before=3 → observed=1`; then `cur=1 → target=2 → observed=2`; then `target=3 → observed=3` |
| Plug | `PLUG … action=on/off result=ok observed=…` |
| Memory | `scan` 144 kB; `read41` 176 kB (peak 336 kB); **daemon 224 kB** |
| vs btproxy | btproxy 5,264 kB + silabs_ncp_bt 2,592 kB; MemFree 9.3→?.6 MB after stop |
| Autostart | Several reboots: `HCBOOT3 → normal reset → RUN_START → system_hello ok → RH rh=56 temp=21.9 → window → connected → login ok → current 4.1=3 → RUN target=3 cur=3 action=none` |

### Pitfalls

1. **ESPHome frame `len` excludes `type`** (payload only) — including it makes the gateway never reply;
2. GATT property bitmap: `READ 0x02 / WRITE_NO_RSP 0x04 / WRITE 0x08 / NOTIFY 0x10`;
3. **WWR (`response=false`) does not wait for response 83** — waiting burns timeouts, 19-step handshake takes 26 s+ → device sleeps (`0x208`);
4. Connect timeout must exceed the chip's 20 s window; `0x208` (HCI Connection Timeout) = sparse advertisements → wait next window; send `DISCONNECT` after failure to clear the slot;
5. **`/tmp/bt_dont_need_startup` is deleted by the 60 s restore** → `sleep 70` then rewrite + kill again;
6. Without `reset_bt_target.sh 1` the chip does not boot → `serial open/hello failed`;
7. `seq` (frame header, 0/1/2 per session) ≠ plaintext counter;
8. CCCD writes are **`01 00 00 00` (4 B)**;
9. Business writes **sent twice** (~14 ms); ack on `0x0021`, result on `0x0024` notify;
10. `login fail step=8` happens occasionally (retry in same window often succeeds);
11. `/var` is ramfs: `/var/log/humidctl.log` is cleared on reboot;
12. The old JS controller is PC-era: no ADB / Mi Home UI / PC Bluetooth needed now.

### Limitations

1. **Humidifier advertisements are sparse** (burst then 17–24 s sleep, occasionally 60 s silence) → a window may have 0 adv;
2. **Probabilistic connect failures** (`r=-14` / `login fail step=8`) — 3 attempts per window (26 s each, 6 s gap), then back to scan, **never block forever**;
3. After a manual gear change in Mi Home the daemon uses old `cur` until next trigger (then reads 4.1 first);
4. **`humidctl` and `btproxy` are mutually exclusive** (same UART);
5. Requires cloud credentials (`sensor_bindkey` / `humidifier_token` / `plug_token`), **which change after re-pairing**;
6. Only tested on **ZNDMWG03LM + 1.5.7_0001** (other firmware/models may differ; 1.5.5+ needs key);
7. This is a **gateway-local autonomous** implementation, not a generic HA integration (for HA use btproxy / XiaomiGateway3).

### Security notes

- **Never commit token / bindkey / beaconkey / gateway key** (`.gitignore` blocks `*-token.txt`, `tokens*.json`, `humidctl.conf`, `raw/`, etc.);
- telnet (`admin/admin`) **LAN only**, never port-forward it; restore/close when done;
- Flashing firmware / editing `startup.sh` is risky — **back up first**;
- **UNLICENSED** — personal project, no distribution/commercial license granted.

### History / legacy

- Old README (**PC-era**: ADB + Mi Home UI + PC BLE stack + btproxy) moved to [`docs/README-legacy.md`](docs/README-legacy.md) (history only);
- `FINAL-REPORT.md` records that era (some conclusions superseded by the gateway-local implementation: no ADB/Mi Home UI, no PC Bluetooth, no btproxy needed now);
- PC-side JS controller (`controller.js` / `lib/` / `ble/secure/` / `miio/`) kept as fallback/debug/protocol reference and unit tests.

### License

Personal project, **no license** (UNLICENSED) — for personal use and reference only; no usage/distribution/commercial license is granted.
