# MotionLab Backend

This folder contains a small Node.js backend that matches `docs/接口约定.md`.

It provides:

- session start / restore
- reference asset upload
- async generation jobs
- project version listing
- event logging
- optional RunningHub Wan-Move submission

## Run

```bash
cd backend
cp .env.example .env
npm run dev
```

In the frontend root `.env.local`:

```env
VITE_USE_MOCK_API=false
VITE_API_BASE_URL=http://localhost:3000
```

Then run the frontend from the repository root:

```bash
npm run dev
```

## Modes

Default mode uses local mock output videos, so the real API path can be tested without cloud credentials.

To call RunningHub, set:

```env
USE_MOCK_GENERATION=false
RUNNINGHUB_API_KEY=...
RUNNINGHUB_WAN_MOVE_WORKFLOW_ID=...
```

Do not commit `.env`, generated assets, or uploaded user-study files.
