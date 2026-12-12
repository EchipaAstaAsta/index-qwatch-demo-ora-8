# QWATCH (Queue Watch) for Beach, Please!

Festival queue map for the hackstage.ai hackathon, made for Beach, Please!. Cameras count the people in each
line and the map shows every wait live. Everything runs locally: no cloud, no internet needed, no video saved.
In this demo one line (the **Live Kiosk**) is counted by a real Hikvision camera; the other lines are simulated.

## What it does

- **Live map** for festival-goers: every bar, food stand, toilet, water point and the gate in green, amber or red,
  plus a search for the nearest water, food, drinks or toilets.
- **Quests:** when a line gets long, a quieter place nearby lowers its prices (3 for 2, 2 for 1, up to -35%).
  GPS (simulated in the demo) sends the quest only to phones standing in the long line. A code is won by playing a
  short minigame; each quest has only as many codes as people needed to even out the two lines.
- **Games:** Choose **Festival-goer → Games** for 12 arcade games, including Light Rig and Queue Switch.
  No quest is required. Back returns to the festival or Quests. The standalone gallery is at `/games/arcade.html`.
  Choose **Quests → Play to win a code** in a line with an active offer for seven quest games.
  Arcade points, rewards and quest codes are simulations, not merchant vouchers.
- **Organizer view:** lines over 15 min flagged, registers to open, festival totals, 30-minute trend, live camera.
- **Forecast:** predicts lines from the lineup and opening hours (set ends, headliner, closings, exit) so quest codes
  and registers can be prepared before a line forms.

- **Back for Lil Vortex:** In FastTrack, enable the return filter to include walking both ways,
  service, the estimated wait and a three-minute buffer. It uses the original demo set time.
- **Compare responses:** In Organizer → Forecast, open Nova Kid’s comparison. Change arrivals,
  adoption and redemption, then scrub through 15 simulated minutes. Reset keeps the snapshot.
- **Sponsor report:** In the isolated campaign, compare redemption spend with a separate hypothetical
  contribution calculation. A redemption does not establish an additional sale.
- **Queue zone:** In Live camera, tap two corners or enter percentages. Crossings toward the bottom
  estimate throughput. The wait estimate needs a full minute and at least three recent crossings.

## Run it

Needs Node.js 18 or newer (https://nodejs.org, or `brew install node` on a Mac). No `npm install`: there are no dependencies.

For smooth live video (25 fps) also install ffmpeg (`brew install ffmpeg` on a Mac). The server finds it by itself
(or set `FFMPEG=/path/to/ffmpeg`) and reads the camera's RTSP stream. Without ffmpeg the picture falls back to
snapshots, about 2 fps. The camera's sub-stream (channel 102) must allow 25 fps: Configuration > Video > Sub Stream
> Max. Frame Rate 25 (this camera came set to 10).

| Mac | Windows | Any |
|---|---|---|
| Double-click `start.command` (first time: right-click > Open, or `chmod +x start.command`) | Double-click `start-demo.bat` | `npm start` |

Then open http://localhost:8080.

### Isolated campaign rehearsal (optional)

Run `QWATCH_LIVE_DEMO=1 QWATCH_LAN_IP=127.0.0.1 PORT=5018 npm start`. Open
http://127.0.0.1:5018/ → **Organizer → Campaign**. This mode is separate from the public demo
and the map simulator. Restarting clears all sessions, codes and totals. No real money is involved.

1. Choose **Rehearsal** before arming. Increase the synthetic count to 2, arm and then increase it to 3.
   One place opens. Closing Campaign stops synthetic sampling; after five seconds no new plays start.
   For camera use instead, obtain permission and participant consent first. Choose **Live camera → Start**.
   Use the laptop camera or explicitly configure an approved `CAM_IP`. Counting is local, boxes only, at ×1.
2. In a separate merchant browser open the merchant link. Choose **Pair merchant** on the organizer,
   scan the private pairing QR or type the key, confirm pairing and hide the key. Never share that screen.
3. In a separate visitor browser open the fan link, start and repeat the three-pad sequence within 45 seconds.
   The one-session voucher lasts five minutes. Scan it in the paired browser or type its code, then choose
   **Redeem**. A second submission must fail. Check the ledger: 4 lei spent, 36 lei remaining.
4. Pause or end to stop new plays. Honor existing reservations and vouchers. Reset only after ending and
   clearing all commitments. If a response is lost, check status before retrying. A code is not proof of purchase.

Loopback links work on this computer only. For phones, use an **approved isolated private network** and set
`QWATCH_LAN_IP` to this computer’s assigned private IPv4 address. Keep the organizer on loopback. Use the
phone’s native camera, or enter the displayed address manually. Internet is not required. This is plain HTTP
with temporary demo credentials, not production authentication. Do not expose it on public Wi-Fi or combine
it with `QWATCH_PUBLIC_DEMO=1`.

### First time with the camera (ordinary local mode)

1. Plug the camera into the computer's Ethernet port and power it on. No IP setup is needed:
   the plugin finds the camera even on self-assigned `169.254.x.x` addresses.
2. On a Mac, if macOS asks whether `node` may accept incoming network connections, click **Allow**
   (camera discovery uses UDP multicast).
3. Open the page, choose **Organizer**, click **Live camera** (bottom left), type the camera password, press **Start**.
   Keep **Remember the login on this computer** ticked.

From then on the camera connects by itself every time the app starts.

**Careful:** Hikvision locks the camera login for about 30 minutes after a few wrong passwords.
The plugin never retries a refused password by itself.

## Files

```
index.html               the whole app: map, festival-goer and organizer views, camera client code (last <script>)
camera-plugin/server.js  the camera plugin and web server (plain Node, no packages)
vendor/yolox/            person detector, kept offline: YOLOX-s (Apache-2.0) + onnxruntime-web 1.20.1 (MIT)
vendor/paper-shaders/   liquid-metal logo engine: @paper-design/shaders 0.0.84 (Apache-2.0, by Paper)
brand/qwatch-mark.svg    QWATCH mark (a Q drawn as a watch); also the favicon
games/arcade.html        12 arcade games; 7 quest options (?quest=<id>)
brand/qwatch.css         Shared fan colors, typography, controls and headers
vendor/                  fallback detector if YOLOX fails: TensorFlow.js 4.22, COCO-SSD 2.2.3, SSDLite MobileNet v2
camera.config.json       created after the first login (saved camera login, this computer only, git-ignored)
start.command            Mac launcher
start-demo.bat           Windows launcher
```

## How it works

```
Hikvision camera --(Ethernet, ISAPI snapshot + Digest auth)--> camera-plugin/server.js --(/cam.jpg)--> index.html
                                                                                                        |
                              YOLOX-s person detector in the browser (vendor/) <-----------------------+
                                                                                                        |
                              people close to the camera  -->  Live Kiosk "N in line"  -->  wait time on the map
```

- **Discovery:** SADP probe on UDP multicast `239.255.255.250:37020` on every network interface.
- **Frames:** `GET /ISAPI/Streaming/channels/102/picture` (sub-stream; falls back to `101`), about 5 frames per second at 1920x1088.
- **Detector:** YOLOX-s runs in a worker thread (onnxruntime-web, wasm, up to 4 threads), about 0.5 s per frame.
  server.js sends cross-origin isolation headers so it can use several threads; without them it runs on one.
- **Counting:** everyone detected counts. Optional: tick "Only count people close to the camera" to count only boxes
  at least 40% of the frame height (`NEAR` in index.html). The count is the median of the last 3 detections (`SMOOTH`).
- **Wait time:** people x time per person / open counters. The Live Kiosk has 1 counter at about 1 min per person.
- **Privacy:** the festival-goer view never shows the picture. Only organizers see it, in the Live Kiosk's details.

### Plugin API (served by camera-plugin/server.js)

| Request | Answer |
|---|---|
| `GET /cam/status` (`?rescan=1` to search again) | `{ ip, model, loggedIn, saved, error }` |
| `POST /cam/login` with `{ user, pass, remember }` | `{ ok, ip, model }` or `{ ok: false, error }` |
| `POST /cam/forget` | forgets the saved login |
| `GET /cam.jpg` | one fresh JPEG frame (409 not logged in, 502 camera error) |

Optional environment variables: `PORT`, `CAM_IP`, `CAM_USER`, `CAM_PASS`, `CAM_CONFIG`.
For a public demo deployment, set `QWATCH_PUBLIC_DEMO=1` to disable camera
login, saved-login removal, image/stream endpoints, and network discovery.

## Coding further

- Map spots and their positions: the `SPOTS` array in `index.html`. A spot with `cam: true` is camera-driven.
- Camera client (panel, detector, kiosk feed): the last `<script>` block in `index.html`.
  Settings at its top: `DETECT_MS`, `MIN_SCORE`, `SMOOTH`, `NEAR`; YOLOX threshold in `YOLOX.minScore`.
- All other spots still use the demo simulation (`tick()` in `index.html`). Each extra camera could feed one more spot.
- Tested camera: Hikvision DS-2CV2Q21FD-IW. Other Hikvision IP cameras with ISAPI should work the same way.
