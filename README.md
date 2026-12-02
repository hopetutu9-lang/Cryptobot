# Binance SMC Futures

Testnet-first multi-user operations console for Binance USDT-M Futures. It retains the existing React dashboard and Express API, uses encrypted per-user credentials and file-backed SQLite, supports manual orders and trade protection, and scans confirmation-based SMC setups.

> Trading futures is high risk. Signals and risk controls do not guarantee profit. Start on Testnet. Use an API key with futures access only; never grant withdrawal permission.

## Requirements

- Node.js 22 or newer and npm
- A Binance Futures Testnet account for initial API testing
- Three private environment values: `ADMIN_PASSWORD` (12+ characters), `JWT_SECRET` (32+ characters), and `ENCRYPTION_KEY` (exactly 64 hex characters)

## Local setup

```sh
cp .env.example .env
```

Set strong unique values in `.env`. Generate an encryption key with `openssl rand -hex 32` and a JWT secret with `openssl rand -base64 48`. Keep `.env` private; it is ignored by Git. Do not paste secrets into source files, issues, or chat.

```sh
npm install
npm run build
npm start
```

Open `http://localhost:5000`. The first administrator is created at startup using `ADMIN_EMAIL` and `ADMIN_PASSWORD`. The default email is `turikumwenayofabrice3@gmail.com`. New users can register with a full name, email, username, and password. Change the administrator password after login.

For frontend/backend hot reload, run `npm run dev`; the UI is served by Vite and proxies `/api` and `/ws` to port 5000. Start the API with `npm run dev:api` if you prefer separate terminals.

## Security and exchange setup

- The app defaults to Binance Futures Testnet. Live trading is disabled unless `ENABLE_LIVE_TRADING=true` and an admin confirms live mode in the control panel.
- Each user connects their own key/secret from Account. Credentials are validated against Binance before storage and encrypted with AES-256-GCM using `ENCRYPTION_KEY`.
- API keys are never returned to the browser. Disable withdrawals on the exchange key.
- Passwords use bcrypt. Session cookies are HttpOnly, SameSite, and Secure in production. Login and registration are rate limited; user-owned trading routes are scoped to separate database files.
- The administrator retains user management, bot controls, and audit-log access.
- Never change `ENCRYPTION_KEY` after credentials have been saved unless you have securely re-encrypted those credentials; losing the key makes them unrecoverable.

## Strategy and risk

The strategy uses closed candles for higher-timeframe direction, liquidity sweeps, and BOS or CHoCH confirmation; Order Blocks are the required entry zone. The default timeframes are 4H direction, 1H informational confirmation, and 15M setup detection; users can change these in the control room. A live price return to a validated block is allowed. FVG, OTE, premium/discount, displacement, and 5M confirmation do not block entries, and no score or confidence threshold is used. Rejected setup reasons are recorded and shown with the signal.

Manual MARKET and LIMIT orders validate exchange precision, quantity, notional, margin, leverage, and position mode. Conditional Stop Loss, Take Profit, and native trailing orders use Binance's USDⓈ-M Futures Algo Order API (`/fapi/v1/algoOrder`) and are queried back from Binance before being reported as active. Trade-protection reconciliation checks TP execution states, moves the stop to break-even/TP1 when enabled, and attempts to recover or emergency-close unprotected positions. Manual positions have independent Break Even, trailing, protection-edit, partial-close, and full-close controls; actions are confirmed against the exchange. Futures trading remains high risk; these features do not guarantee profit.

The scanner discovers USDT-quoted perpetual contracts in `TRADING` status through `exchangeInfo`, caches the list briefly, isolates symbol failures, and advances through the full universe in bounded automatic batches. Manual scans can request the full eligible universe; Binance rate limits pause scans rather than claiming completion.

## Database and persistent storage

SQLite remains the database and is created automatically at `DATA_DIR/trading.db` (default `./data/trading.db`). Existing administrator data is preserved there; each other account gets `DATA_DIR/users/<user-id>/trading.db`. Schema changes are migrated on startup. Back up the whole data directory and matching encryption key together. Do not commit database files.

## Docker

```sh
docker build -t binance-smc-futures .
docker run --rm -p 5000:5000 \
  -e ADMIN_EMAIL=turikumwenayofabrice3@gmail.com \
  -e ADMIN_PASSWORD='choose-a-long-unique-password' \
  -e JWT_SECRET='set-at-least-32-random-characters-here' \
  -e ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -e DEFAULT_ENVIRONMENT=testnet \
  -e ENABLE_LIVE_TRADING=false \
  -v bot-data:/app/data \
  binance-smc-futures
```

For production, inject secrets via the hosting platform's secret manager instead of shell history.

## Railway deployment

1. Create a private GitHub repository. Upload the extracted project files directly to its root (not inside another nested project folder). Keep `.env`, `node_modules`, and `data/*.db` out of Git.
2. In Railway, create a project from that GitHub repository. The included `railway.toml` selects the Dockerfile and health endpoint. Railway provides `PORT`; the app listens on it.
3. Add a persistent volume mounted at `/app/data`, then set `DATA_DIR=/app/data`. This directory must persist for the admin database and each user's database.
4. Add `ADMIN_PASSWORD`, `JWT_SECRET`, and `ENCRYPTION_KEY` through Railway Variables. Ensure the encryption key is 64 hexadecimal characters. Set `NODE_ENV=production`, `DEFAULT_ENVIRONMENT=testnet`, and `ENABLE_LIVE_TRADING=false`.
5. Add a Railway public domain and wait for the `/api/healthz` health check to pass. Sign in, change the admin password, connect Testnet credentials, and validate before enabling automation.
6. Only consider live trading after independent testing and explicit confirmation in the app. Set `ENABLE_LIVE_TRADING=true` in the platform variables to permit the explicit admin control; production still defaults to Testnet until configured.

## Tests

```sh
npm test
```

Tests start an isolated server with throwaway secrets and a temporary SQLite directory, exercise admin bootstrap, registration, username login, profile edits, role checks, per-user settings/database isolation, AES-GCM round trips, and default Testnet policy. Synthetic candle tests cover bullish and bearish SMC setups, non-blocking 1H context, configurable timeframes, closed candles, explicit rejection reasons, and absence of scores. Mocked Binance market-data tests verify `exchangeInfo` eligibility, ticker filtering, HTTP 429 retry, and HTTP 418 backoff. These automated tests do not connect to Binance Testnet or submit authenticated orders; validate execution with a dedicated Testnet account before enabling real trading.

## Main routes

- `GET /api/healthz` — health check
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` — accounts and sessions
- `GET/PUT /api/profile`, `POST /api/manual/orders` — personal profile and manual trading
- `POST /api/binance/validate`, `POST /api/binance/connect`, `DELETE /api/binance/credentials` — personal Binance connection
- `GET /api/dashboard`, `/api/markets`, `/api/signals`, `/api/trades`, `/api/positions` — authenticated app data
- `POST /api/positions/:symbol/partial-close`, `POST /api/positions/:symbol/break-even`, `PUT /api/positions/:symbol/management`, `PUT /api/positions/:symbol/protection`, `POST /api/positions/:symbol/close` — exchange-backed position management
- `/ws` — authenticated market updates

The source of truth is the API route implementation; all private endpoints require authentication and admin-only controls enforce role checks.
