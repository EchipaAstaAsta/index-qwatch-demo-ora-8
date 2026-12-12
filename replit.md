# Running QWATCH on Replit

The project uses its existing dependency-free Node.js server. The Replit workflow
starts it with `PORT=5000 npm start`; open the app through the Replit preview.

Node.js 18 or newer is required. There are no npm packages to install.

The festival map and demo simulation work without camera setup. Live camera
features require a Hikvision camera that the Replit environment can reach over
the network. A camera on a user's local network is generally not reachable from
the hosted Replit environment, and SADP camera discovery may not work there.
Do not enter a camera password unless the camera is reachable from this server.

For local use, run `npm start` and open `http://localhost:8080`. Optional camera
settings are documented in `README.md`.
