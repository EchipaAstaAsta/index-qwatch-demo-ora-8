# Running QWATCH on Replit

The project uses its existing dependency-free Node.js server. The Replit workflow
starts it with `QWATCH_PUBLIC_DEMO=1 PORT=5000 npm start`; open the app through
the Replit preview.

Node.js 18 or newer is required. There are no npm packages to install.

The festival map and demo simulation work without camera setup. The public
deployment runs with camera controls and camera discovery disabled. Local runs
with `npm start` keep the existing camera features enabled. A camera on a user's
local network is generally not reachable from the hosted Replit environment.

For local use, run `npm start` and open `http://localhost:8080`. Optional camera
settings are documented in `README.md`.
