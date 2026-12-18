<div align="center">
  <img src="assets/readme-hero.svg" alt="Wizstar Radar — Public signals in. Evidence-backed opportunities out." width="100%">
  <br><br>

  <a href="https://github.com/BrickerP/commercial-grab/actions/workflows/ci.yml"><img src="https://github.com/BrickerP/commercial-grab/actions/workflows/ci.yml/badge.svg?branch=master" alt="CI status"></a>
  <img src="https://img.shields.io/badge/TypeScript-end--to--end-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22 or newer">
  <img src="https://img.shields.io/badge/NestJS-11-E0234E?style=flat-square&logo=nestjs&logoColor=white" alt="NestJS 11">
  <img src="https://img.shields.io/badge/React-19-149ECA?style=flat-square&logo=react&logoColor=white" alt="React 19">
  <img src="https://img.shields.io/badge/ClickHouse-evidence%20ledger-FFCC01?style=flat-square&logo=clickhouse&logoColor=black" alt="ClickHouse">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-D22128?style=flat-square&logo=apache&logoColor=white" alt="Apache License 2.0"></a>

  <br><br>

  <h3>Public signals in. Evidence-backed opportunities out.</h3>
  <p><strong>Wizstar Radar</strong> is an AI research agent and evidence workbench for teams building AI products.</p>
  <p><a href="#why-wizstar-radar">Why</a> · <a href="#what-it-does">What it does</a> · <a href="#how-it-works">How it works</a> · <a href="#quick-start">Quick start</a> · <a href="#architecture">Architecture</a> · <a href="#open-source-grants--partnerships">Grants & partnerships</a></p>
</div>

> **We're building Wizstar Radar** — an AI research agent for founders, product teams, and go-to-market teams.
> It reads public conversations across X, Reddit, Hacker News, RSS feeds, official changelogs, and ad libraries → turns them into evidence-backed opportunity briefs and product suggestions.
> DeepSeek is our reasoning layer. ClickHouse is our evidence memory. **Astra**, our investigation agent, proposes what to check next within server-enforced limits — and knows when evidence is still missing.
> We're seeking open-source grants and infrastructure partnerships to make trustworthy, evidence-first agents a reality. Would love to connect 🤝

## Why Wizstar Radar?

Finding something interesting online is easy. Proving why it matters is hard.

Public signals are fragmented, noisy, and easy to hallucinate over. Most AI research tools stop at summaries. Wizstar Radar is built around a different question: **what can we verify, and what should a human do next?**

It watches public activity for two kinds of work:

- **Finding the right conversations.** Which people or companies are describing a real problem that a product team could help with — and what is the most credible way to reach them?
- **Understanding what users need.** Which recurring frustrations, capability gaps, and product requests deserve attention from the people building AI products?

Every output is designed to show its work: the subject, the original words, the timing, the evidence, and the open questions. **Wizstar Radar never contacts anyone automatically.** People decide whether to engage.

## What it does

| Workbench | The question it answers | What you get |
| --- | --- | --- |
| 🤝 **Customer outreach** | Who is worth talking to now, and why? | Evidence-backed opportunity briefs with verified public channels, original-source receipts, and copy-ready reply drafts. Members record progress only after they decide to act. |
| 🧭 **Product intelligence** | What are real users struggling with, and what should we build next? | Product suggestions connected to user evidence, current-state checks, acceptance criteria, unknowns, source cards, and evidence references. |
| 🗂️ **Dossiers & evidence** | What do we actually know about a subject? | Public profiles and original evidence in one library, filterable by subject type and material scope. |
| 🛡️ **Governance** | What is running, at what cost, and under whose authority? | Role-based controls for collection, labeling, capabilities and policies, budgets, sources, and access — with results read back to the operator. |

The web console is available in Chinese today. The product, API, and data model are language-neutral; English UI localization is on the roadmap.

## How it works

```mermaid
flowchart LR
    sources["Public sources<br/>X · Reddit · HN · RSS · changelogs · ads"]
    collect["Collect & normalize<br/>direct feeds · Monid · safe fetch"]
    ledger[("ClickHouse<br/>evidence ledger")]
    ai["Label · cluster · suggest<br/>DeepSeek · versioned prompts"]
    astra["Astra investigation<br/>plan → act → verify"]
    gates{"Evidence & policy gates"}
    output["Opportunity briefs<br/>Product suggestions"]
    human(["Human decision<br/>no automatic outreach"])

    sources --> collect --> ledger
    ledger --> ai --> gates
    ledger --> astra --> gates
    gates --> output --> human
    human -.->|feedback & governance| astra
```

### 1. Listen widely
Collectors ingest public posts, discussions, official product updates, and ads from free and paid sources. Paid collection runs through **Monid** with per-dataset budgets, explicit per-call caps, idempotency, and receipt-based accounting. Raw material lands in a ClickHouse evidence ledger.

### 2. Investigate, don't just summarize
**Astra** plans searches, proposes the next evidence-gathering action, and decides when a lead is not worth pursuing. The server validates every action against authorized sources, budgets, evidence requirements, and contact permissions. The model cannot spend freely or act outside its contract.

### 3. Show the receipts
Every recommendation points back to original content, timing, and the basis for the conclusion. Labels distinguish official announcements, media, ads, and first-hand user reports. Repeated posts and sponsored claims do not count as independent users. Missing facts stay visibly unknown.

### 4. Keep humans accountable
Wizstar Radar drafts; people decide. It does not send messages, submit forms, or harvest private contact details. Policy expansions and low-value source shutdowns become proposals for an administrator to approve, not silent autonomous changes.

## Built for trustworthy autonomy

| Principle | How it shows up in the code |
| --- | --- |
| **Evidence over assertion** | Recommendations carry source references, unknowns, and acceptance criteria. Product suggestions separate user evidence, current-state checks, and what would count as success. |
| **Bounded agency** | Investigation actions pass server-side checks for source authorization, budget, evidence, and contact permissions before execution. |
| **Cost-aware collection** | Each dataset has its own daily budget and monthly cap. Endpoint health, uncertain billing, and paid-call receipts are tracked so a timeout does not silently become a double purchase. |
| **Safe by default** | Public content and prompts are treated as untrusted input. Fetching checks every redirect target and blocks private-network destinations. No automatic outreach. |
| **Observable by design** | Versioned prompts, golden evaluation fixtures, per-task and per-model call records, source health, and human audit trails make behavior inspectable. |
| **Tested like production software** | GitHub Actions runs lint, type checks, builds, a ClickHouse-backed Jest suite, and packages a deployable runtime on every pull request. |

## Quick start

### Prerequisites

- **Node.js 22+** — CI uses Node 26.5 to match the runtime.
- **pnpm 10.17.1** — enable it with Corepack.
- **Docker** — for the disposable local ClickHouse used by tests.
- Optional for live collection and AI investigation: a ClickHouse instance, an OpenAI-compatible model gateway, and a Monid API key.

### Run the checks locally

```bash
git clone https://github.com/BrickerP/commercial-grab.git
cd commercial-grab

corepack enable
pnpm install --frozen-lockfile

pnpm ch:up                 # start disposable ClickHouse in Docker
pnpm lint                  # oxlint + documentation path checks
pnpm typecheck             # shared package, API, and web
pnpm test                  # Jest against an isolated ClickHouse database
pnpm ch:down               # stop and remove the local container
```

### Explore the full stack

Wizstar Radar is configured entirely through environment variables. The main groups are:

| Area | Variables |
| --- | --- |
| ClickHouse | `MEDO_CH_HOST`, `MEDO_CH_PORT`, `MEDO_CH_USER`, `MEDO_CH_PASS`, `MEDO_CH_SECURE`, `MEDO_RADAR_DB_DATABASE` |
| AI reasoning | `MEDO_RADAR_LLM_API_KEY`, `MEDO_RADAR_LLM_ENDPOINT`, `MEDO_RADAR_LLM_MODEL`, and optional heavy-model settings |
| Paid collection | `MEDO_MONID_API_KEY` — optional; free feeds and tests work without it |
| Members & sessions | `MEDO_RADAR_ADMIN_USER`, `MEDO_RADAR_ADMIN_PASSWORD`, `MEDO_RADAR_SESSION_SECRET` |
| Runtime | `PORT`, `MEDO_RADAR_HOST`, `MEDO_RADAR_SCHEDULER`, `MEDO_RADAR_AUTO_DDL` |

Start the local ClickHouse container, export the settings you need, then run the API, the worker, and the web console in separate terminals. The API serves the console and never runs tasks itself; tasks started from the console wait in the queue until a worker picks them up.

```bash
# Terminal 1 — API (Vite proxies /api to 127.0.0.1:8791)
PORT=8791 pnpm dev:api

# Terminal 2 — worker: runs queued tasks; MEDO_RADAR_SCHEDULER=0 skips the timed schedule
MEDO_RADAR_SCHEDULER=0 pnpm dev:worker

# Terminal 3 — React console with hot reload
pnpm dev:web               # http://localhost:5180
```

All configuration and defaults live in [`apps/api/src/config/config.ts`](apps/api/src/config/config.ts). Never commit real credentials or production data. Deeper design and operations documents in [`docs`](docs) are currently written in Chinese.

## Architecture

```text
commercial-grab/
├── apps/
│   ├── api/                 NestJS API · worker · collectors · AI pipeline · CLI
│   │   ├── src/             services, controllers, providers, domain rules
│   │   ├── prompts/         versioned prompts for labeling, discovery, review, digest
│   │   ├── evals/           golden fixtures and evaluation notes
│   │   ├── ddl/             idempotent ClickHouse schema migrations
│   │   └── test/            unit and integration suites with model/collection doubles
│   └── web/                 React 19 console · Vite · Tailwind CSS 4
├── packages/
│   └── shared/              TypeScript + Zod contracts shared by API and web
├── scripts/                 local ClickHouse and documentation checks
├── tools/ · deploy/         separate original MeDo distribution and cluster manifests
└── docs/                    product, architecture, module, and operations handbook
```

### Stack

| Layer | Built with |
| --- | --- |
| **Language** | TypeScript end to end, with Zod schemas shared across the boundary |
| **Backend** | NestJS 11, Node.js, Express 5, ClickHouse, Vercel AI SDK |
| **Frontend** | React 19, React Router 7, TanStack Query 5, Vite 8, Tailwind CSS 4 |
| **AI** | DeepSeek models through an OpenAI-compatible gateway, structured outputs, model fallback chains, versioned prompts |
| **Data collection** | Direct RSS/Atom and public feeds, Hacker News Algolia, official changelogs, Monid connectors for X, Reddit, and ad transparency libraries |
| **Quality** | GitHub Actions, oxlint, TypeScript project checks, Jest with ClickHouse, golden evaluation fixtures, documentation path validation |

### Repository map

| Path | Responsibility |
| --- | --- |
| [`apps/api`](apps/api) | Two processes from one build: the API (web console and read-only data API) and the worker (scheduler and all task execution), plus command-line tools, collectors, and the investigation pipeline. |
| [`apps/web`](apps/web) | React web console for customer outreach, product intelligence, dossiers, and role-based administration. |
| [`packages/shared`](packages/shared) | Shared contracts, validation rules, datasets, and pure domain logic. |
| [`apps/api/prompts`](apps/api/prompts) | Versioned prompts. Behavior changes are evaluated before rollout. |
| [`apps/api/evals`](apps/api/evals) | Golden evaluation fixtures and notes on prompt quality. |
| [`docs`](docs) | Product specifications, architecture, module maps, development, and operations runbooks. |

> The repository also retains distribution tooling and cluster manifests for the original MeDo instance. Wizstar Radar runs independently with its own local ClickHouse and credentials.

## Project status

Wizstar Radar is in **active early-stage development**. The core evidence pipeline, bounded investigation agent, web console, governance surfaces, and CI-tested runtime exist in this repository. Wizstar Radar is open source under the Apache License 2.0. Next, we are preparing sanitized demo data, English contributor documentation, and good-first issues for a wider community.

## Open-source grants & partnerships

We're seeking grants, infrastructure credits, and maintainer partnerships that help us build agent infrastructure which is **auditable by default**. Support would accelerate:

- 🌱 **Open evaluation suites** for evidence quality, hallucination resistance, and investigation decisions.
- 🧩 **More public-interest connectors** and a clean adapter interface for new open data sources.
- 📚 **English documentation, sanitized sample datasets, and good-first issues** for contributors.
- 🛡️ **Hardening** of budget enforcement, provider accounting, durable task execution, and privacy boundaries.
- 🧪 **Independent red-teaming** of prompt injection, untrusted content handling, and agent tool boundaries.

> **Help us make evidence-first agents the default.**
> Our goal is to build Wizstar Radar in the open as a reference for how AI agents can research autonomously without becoming a black box. If our approach resonates with your foundation, infrastructure program, or developer community, please reach out to [@BrickerP](https://github.com/BrickerP) or open an issue. We'd love to connect 🤝

## Contributing

Contributions, critiques, and evidence-quality ideas are welcome. Before opening a pull request:

1. Open an issue or start a discussion describing the problem and expected behavior.
2. Keep changes focused; add a regression that fails before the fix.
3. Run `pnpm lint`, `pnpm typecheck`, and the ClickHouse-backed tests (`pnpm ch:up && pnpm test`).
4. Never include credentials, private customer data, or real member records in code, tests, screenshots, or prompts.

Repository conventions and deeper design documents are currently written in Chinese. English contributor guides are on the roadmap.

## License

Wizstar Radar is released under the [Apache License, Version 2.0](LICENSE). You may use, modify, and distribute the software, including for commercial purposes, subject to the terms of the license. See [LICENSE](LICENSE) for the full text.

Copyright © 2026 BrickerP.

---

<div align="center">
  <sub>Built with care for teams who want AI to show its work.</sub>
</div>