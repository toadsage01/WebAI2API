> **DELIVERY NOTE (2026-09-10):** The canonical home for this research is
> `myforge/docs/research/` (kairos repo). It is committed there and awaiting push —
> the myforge fine-grained PAT currently lacks Contents:Write, so this copy is
> mirrored to WebAI2API (the research's subject repo) so nothing is lost. When the
> myforge token is fixed, `git push` in myforge publishes commit 47bc9be.

# Web-Chat-as-API: Can LLM Web Pages Be Used 100% Like API-Routed Models?

**Research iteration 1 — 10 September 2026**
**Scope:** feasibility, ecosystem survey (keyword-swept, source-inspected), technical gap analysis, and a concrete architecture for kairos on 8 GB RAM / no GPU / zero budget.
**Method:** direct source inspection of your three repos (WebAI2API fork, myforge/kairos, temporal-graph-Memory-OS) + shallow clones of 7 major ecosystem projects + GitHub keyword sweep (~20 queries) + current web research on free tiers, enforcement actions, and anti-bot state. Every claim is sourced at the end.

---

## 0. Executive summary — the verdict up front

**Short answer: the API *shape* can be 100% OpenAI-compatible; the API *guarantees* cannot. Any architecture that pretends otherwise will break. The winning move is not "make web pages into an API" — it is "make one OpenAI-compatible router where web pages are one supplier among several."**

Three findings drive everything below:

1. **You already solved the hardest web-bridge problems** (SSE interception, session continuity, sticky workers, JSON mode, response validation). Your remaining web-bridge pain points (z.ai peak-hours dialog, GPT truncation) are engineering bugs with known fix patterns — they are *not* reasons the approach is dead.
2. **The ecosystem exploded since you found WebAI2API in June 2026.** There are now four distinct approach families, and the biggest projects (CLIProxyAPI 51k★, AIClient2API 8.8k★, opencodex 14k★) wrap *CLI/IDE OAuth subscriptions*, not web pages. Meanwhile an even more important idea appeared: **HAR-driven auto-generated adapters** (skill-webAI2api) — the "schema master" pattern applied to adapters instead of graph schemas. That is the direction kairos should own.
3. **The enforcement climate is the real constraint, not technology.** Anthropic explicitly banned subscription-OAuth in third-party tools (Feb 2026) before settling into metered "extra usage" billing (Apr 2026); GitHub's abuse detection warns/suspends Copilot proxies. Web-chat bridging is throttled (z.ai 5-hour quota cycles) rather than banned. **Legit free API tiers in Sept 2026 are genuinely good** — Gemini 3.6 Flash free at 1,500 req/day, NVIDIA NIM free at 10,000 req/day, Groq gpt-oss-120b free at 1,000 req/day, GLM-4.7-Flash permanently free. A zero-cost stack should be built **free-tier-first, web-bridge-second, local-model-as-floor**.

The recommended target architecture is in §5; the ranked action plan is in §7.

---

## 1. Where your stack stands today (audit)

### 1.1 What your fork actually is

Your fork of `foxhui/WebAI2API` (v3.0.0) is **+1,236 / −688 lines across 14 files** on top of upstream — this is a serious fork, not a config tweak:

| File | Delta | What you built |
|---|---|---|
| `src/backend/adapter/zai_text.js` | **+530 new** | chat.z.ai adapter: model picker UI automation, network-response capture (POST matching on completion endpoints), DOM fallback, busy/error detection, randomized-backoff retry |
| `src/backend/adapter/claude_text.js` | ~419 rewritten | SSE interception instead of DOM polling (the correct pattern) |
| `chatgpt_text.js`, `deepseek_text.js`, `gemini_text.js` | ~110–140 each | session continuity (sessionCache Map) |
| `src/backend/pool/PoolManager.js` | +104 | conversationAffinity Map → sticky worker per conversationId |
| `src/server/api/openai/parse.js` | +89 | XML tags, json_mode, conversationId extraction |
| `routes.js` / `queue.js` | small | conversationId pass-through |
| `constants.js` | timeout raise | waitTimeout 600000 |

On the kairos side, the integration surface is already correct: LiteLLM router with `api_base: http://localhost:3006/v1`, `openai/` prefix, `stream: True` always, `litellm.drop_params`, json_mode pass-through, response validation (min/max length, HTML detection, fence check), `&lt;think&gt;` stripping, normalizer fallback. That is a *textbook* client for an imperfect OpenAI-compatible server — most consumers are far more brittle than this.

### 1.2 Root-cause analysis of your known pain points

**z.ai "peak hours" dialog, 4–13 manual retries.** This is systemic, not your bug: z.ai throttles web chat during peak traffic (documented in Feb–Jun 2026 coverage of GLM-5/5.2 peak throttling), and the free web chat runs on 5-hour quota cycles. Your adapter's retry loop currently re-navigates the whole page per attempt (`gotoWithCheck` at the top of each attempt). Your *manual* workaround (ESC to dismiss the dialog, press send again — prompt stays loaded in the textbox) is much cheaper and is exactly what the adapter should do. §5.3 gives the fix design.

**GPT-4o truncation on long outputs.** You traced it to the SSE listener terminating early (idle timer in `waitApiResponse`/`page.js`). Two aggravating factors: fixed idle windows misclassify long "thinking gaps" as stream end, and ChatGPT's stream carries final-response framing that PR #115 already tried to handle (your fork includes that fix; the bug persists past it). Fix pattern: terminate on *stream-end evidence* (network response completion event, `[DONE]`/finished markers), not on silence; then post-validate completeness (balanced code fences, terminal punctuation, JSON validity in the kairos normalizer). §5.3.

**OpenRouter free-model 429 storms.** Your own journey notes already diagnosed this: all `:free` models share upstream provider pools, so a chain of three `:free` models is "one provider with three doors." The Sept-2026 numbers make it worse: without a $10 balance you get **50 requests/day** total on `:free` models (20 RPM). With $10 deposited (not spent), 1,000/day. OpenRouter `:free` is a *supplementary* provider at best. Provider diversity — which your notes already call for — is codified in §5.1.

**Upstream rot.** `foxhui/WebAI2API` (1,335★, 349 forks) has not been pushed since **2026-07-10**; 41 open issues include long-run CLICK_TIMEOUT failures (#30, 23 comments), doubao_text broken by a web-UI change (#123, Aug 27, unfixed), Qwen requests (#118), and "official API vs this API" differences (#114). Someone is also proposing a tool-calling fork (#121). Lesson: **you own your fork's maintenance from here** — upstream will not save you when a site changes its UI. This is the strongest argument for the auto-adapter direction in §5.4.

### 1.3 What the Memory OS (Graphiti) needs from the bridge

From your own `temporal-graph-Memory-OS` API notes, Graphiti requires:

- `OpenAIGenericClient` against `/v1/chat/completions` with **structured output** (`json_schema`, or `json_object` fallback where the schema is prompt-injected — your json_mode work maps directly onto this),
- `OpenAIEmbedder` against **`/v1/embeddings`** with a configurable `embedding_dim`.

The first requirement is already satisfied by your bridge. **The second is the one true functional gap: no web chat exposes an embeddings endpoint, and WebAI2API does not implement `/v1/embeddings`.** Every other gap (models list, usage stats, tool calls) is quality-of-life; embeddings is *load-bearing* for the Memory OS. §5.2 closes it with a local CPU embedder, which is also the only zero-cost option with no rate limit.

---

## 2. The ecosystem map (September 2026, keyword-swept)

Four families now exist. They differ on **what they impersonate** — the browser, the HTTP session, or the official CLI — and that choice determines their failure modes.

### 2.1 Family A — Browser-automation bridges (WebAI2API's family)

Drives a real (anti-detect) browser with logged-in profiles, intercepts network responses, exposes OpenAI-compatible API. Highest compatibility with hard targets; highest RAM cost; slowest.

| Project | ★ | Status | Notes |
|---|---|---|---|
| **foxhui/WebAI2API** (your base) | 1,335 | stale since 2026-07-10 | Camoufox-based; 20 adapters (LMArena, Gemini + Biz, ChatGPT, Claude, DeepSeek, Sora, Doubao, zai.is, ZenMux, NanoBananaFree, Google Flow); pool/worker + failover + WebUI/VNC; Chinese-first codebase |
| **Amm1rr/WebAI-to-API** | 1,364 | active (2026-09-05) | Python (Poetry) + Playwright; clean provider architecture; currently **Gemini-only** (WebAPI backend + browser-native runtime, extended-thinking flag); health/diagnostics endpoints; dashboard + Swagger |
| **linuxhsj/openclaw-zero-token** | 5,172 | active (2026-09-10) | Fork of **OpenClaw** (the ex-Clawdbot/Moltbot assistant, 250k★ by Mar 2026) — **11 web-chat providers** (DeepSeek, Qwen intl+cn, Kimi, Claude, Doubao, ChatGPT, Gemini, Grok, GLM both zhipu+intl, Xiaomi MiMo, Manus) via **CDP attach to your own Chrome debug profile**; verified tool calling incl. `web_search` and `exec` on most providers |
| **gemini-web2api** | — | active (2026-08-14) | Python bridge, Gemini web → OpenAI-compatible |
| **Kriswd/webllm-gateway** | 31 | active (2026-07-26) | Qwen/DeepSeek **web models into OpenAI/Anthropic-compatible agent toolchains** (OpenClaw, Hermes, Claude Code…) |
| **madderscientist/WebAI2API** | 26 | pushed 2026-09-10 | Fork focused on DeepSeek web; supports **completions + Responses API + tool calling**, works with codex/copilot |
| **CloudWaddie/LMArenaBridge** | 405 | active (2026-08-29) | LMArena via userscripts → OpenAI API (the userscript variant of Family A) |

**Takeaways:** (a) the CDP-attach-to-your-own-Chrome pattern (openclaw-zero-token) is a lighter-weight alternative to spawning Camoufox instances — one browser, many tabs, your real logins; (b) tool-calling-over-web-UI is proven by multiple projects; (c) nobody in this family ships `/v1/embeddings` either.

### 2.2 Family B — Token-capture + HTTP reverse proxies (no browser at runtime)

Captures cookies/tokens from a logged-in session, then replays the site's *private HTTP API* directly. Cheap (no browser), fast — but breaks on TLS-fingerprint checks, token expiry, and API changes. Z.ai's anti-bot is known to break direct replay (FreeGLMKimiAPI ships a browser fallback for exactly this reason).

| Project | ★ | Status | Notes |
|---|---|---|---|
| **snake-aabb-wtf/skill-webAI2api** | 32 | 2026-07-31 | **The strategic one.** An AI *skill* (SKILL.md + templates) that takes a **HAR file** (F12 → Network → save), auto-identifies the chat endpoint by scoring heuristics (POST + `/api/chat` + `messages` array + SSE content-type…), extracts auth/headers/cookies, and **generates a working FastAPI adapter + server** for *any* chat site. Handles SSE→OpenAI chunks, WebSocket, **PoW auto-solve** (DeepSeek's `create_pow_challenge` SHA256-prefix scheme), and **DSML prompt-injected tool calling** with a StreamSieve separator. Limitations: text-only, no `json_mode`/`seed`/`response_format` |
| **ForgetMeAI/FreeGLMKimiAPI** | 69 | 2026-06-20 | GLM/Z.ai + Kimi web accounts → local OpenAI **and Anthropic**-compatible API; **emulated `tool_calls` via prompt protocol**; multi-account `auth.json` + round-robin + cooldown; browser fallback + optional CloakBrowser because z.ai anti-bot breaks direct requests |
| **xiaoY233/Kimi-Free-API** | 60 | 2026-02-26 | Kimi reverse: K2 thinking mode, web search, agent conversations, long docs, multimodal, multi-account |
| **henrique-coder/perplexity-webui-scraper** | 125 | 2026-09-07 | Perplexity reverse: Python client + **MCP server** + REST API |
| **jamie950315/pplx-proxy** | 22 | 2026-09-09 | Perplexity **Pro subscription** → OpenAI-compatible + MCP |
| **mirrorange/clove** | 772 | 2026-03-28 | Claude.ai reverse proxy (the clewd lineage) |
| **lanqian528/chat2api** | 3,806 | dormant (2025-05) | The classic ChatGPT web→API; dead lineage, historically important |
| duck2api family | ~100 | dormant (2025) | DuckDuckGo AI chat wrappers — you already wrote this off; the lineage stopped moving when DDG stopped being a free frontier-model source |

**Takeaways:** (a) the **HAR→auto-adapter skill is the single most important idea in this research** — it turns "write a 500-line adapter by hand" into "capture 2 minutes of network traffic and let an agent generate the adapter," which is the same move your Graphiti schema-master made for graph schemas; (b) emulated tool-calling via prompt protocol is a solved pattern (three independent implementations); (c) PoW challenges (DeepSeek) are auto-solvable in-process — no captcha farm needed.

### 2.3 Family C — CLI/IDE subscription wrappers (the 2026 explosion)

Wraps the **official CLI tools' OAuth** (Claude Code, Codex CLI, Gemini CLI, Grok Build, Qwen Code, iFlow, Kimi CLI, Antigravity, Windsurf/Devin free tiers, GitHub Copilot) into OpenAI/Anthropic-compatible endpoints. No browser, no reverse-engineered web API — it *is* the official client protocol, just re-exposed.

| Project | ★ | Notes |
|---|---|---|
| **router-for-me/CLIProxyAPI** | **51,260** | The giant. Go. Wraps Antigravity, Codex, Claude Code, Grok Build (+ Gemini CLI/API key, Kimi OAuth, Qwen, iFlow). OpenAI incl. Responses API, Gemini, Claude, Grok-compatible endpoints; multi-account round-robin; streaming + tools + multimodal; management API; desktop client (EasyCLIProxyAPI); usage dashboards from the community (CPA-Manager-Plus etc.) |
| **lidge-jun/opencodex** | 14,188 | Universal provider proxy for OpenAI Codex & Claude Code |
| **justlovemaki/AIClient2API** | 8,766 | Multi-protocol proxy: Antigravity, Codex, Grok, Kiro, OpenAI, Claude…; 100k+ Docker pulls |
| **ericc-ch/copilot-api** | 4,116 | GitHub Copilot → OpenAI **and Anthropic** compatible, incl. `/v1/embeddings`; Claude Code one-flag integration; rate-limit control + manual approval mode; carries an explicit GitHub abuse-detection warning |
| **BenedictKing/ccx** | 3,972 | Claude/Codex/Gemini API proxy |
| **dwgx/WindsurfAPI** | 2,966 | Windsurf / Devin Desktop's 100+ models → API |
| **sums001/Windows-Copilot-API** | 1,236 | Windows Copilot reverse → GPT-5-family models |
| **teng-lin/notebooklm-py** | 19,245 | NotebookLM unofficial Python API + agentic skill (the "your own web session, scripted" pattern at scale) |
| **nettee/gemini-cli-proxy** | 152 | Wrap **Gemini CLI's free tier** as an OpenAI-compatible API |
| **youssefvdel/qwengate** | 190 | Qwen chat account → OpenAI-compatible gateway |
| **AprilNEA/BYOKEY** | 130 | "Turn AI subscriptions into standard API endpoints" |
| **PAIArtCom/Clipal**, **CaddyGlow/ccproxy-api**, **nghyane/launchdock** | 274/147/330 | Local gateways unifying Claude Code / Codex / Gemini CLI behind one endpoint |

**The enforcement record (this family's price of admission):**

- **2024:** `copilot-gpt4-service` (Copilot → GPT-4 API) killed by Microsoft enforcement — the precedent.
- **Jan 2026:** Anthropic starts disabling Claude accounts; an OpenCode issue (#6930) documents a ban after OAuth login on a Max plan.
- **Feb 19, 2026:** Anthropic updates legal terms to **explicitly prohibit subscription OAuth tokens in third-party tools**; week-of disruption for CLIProxyAPI-class users.
- **Mar 2026:** reports of accounts banned after following model-suggested proxy setups.
- **Apr 7, 2026:** Anthropic shifts to **metering OAuth-proxied requests as "extra usage"** — billed at API rates against a spending cap instead of outright bans (for now).
- **2026 ongoing:** GitHub's abuse detection warns then suspends Copilot-proxy accounts (copilot-api README carries GitHub's own Security Notice); Copilot Pro trials were paused in Apr 2026, partly around proxy abuse.

**Takeaways:** Family C delivers the best raw quality-per-dollar *if you already hold subscriptions*, but it is the most legally contested lane, with demonstrated ban risk and unilateral repricing (Anthropic's metered-usage move). It should be an **optional layer** in kairos — supported, isolated behind the router, never load-bearing. Notably, **Gemini CLI's free tier wrapped as an API** (nettee/gemini-cli-proxy, and CLIProxyAPI's Gemini support) is the least risky member of this family because Google's free tier is generous and enforcement against personal-scale use has been absent.

### 2.4 Family D — Legitimate free API tiers (the foundation nobody should skip)

Current verified numbers (Sept 2026, from `mnfst/awesome-free-llm-apis` + provider pages):

| Provider | Free models (examples) | Rate limits | Notes |
|---|---|---|---|
| **Google AI Studio** | Gemini 3.6 / 3.5 Flash (1M ctx), Flash-Lite | 15 RPM, **1,500 req/day** (Flash-Lite 30 RPM) | No card; free-tier prompts may train models; **Gemini embedding models are also free** |
| **NVIDIA NIM** | nemotron-3-super-120b-a12b (262K ctx), nano-30b | **40 RPM, 10,000 req/day** | Needs (free) NVIDIA Developer membership; trial-use logging condition |
| **Groq** | gpt-oss-120b / 20b (131K ctx), groq/compound | 30 RPM, 1,000 req/day | LPU speed; excellent JSON/function-calling support |
| **Z.ai / Zhipu** | **GLM-4.7-Flash (200K ctx)** — permanently free on bigmodel.cn; GLM-5.3-Flash limited-time free on z.ai intl | 1 concurrent request | The *official* free counterpart of your chat.z.ai bridge; GLM-4.6V-Flash free multimodal |
| **Mistral** | Mistral Medium 3.5 (128B), Small 4 — free mode | ~1 RPS, 500K TPM, ~$10/mo credits | Opt out of training if desired |
| **Cohere** | Command A+ (218B) trial | 20 RPM, 1,000 calls/mo | Non-commercial trial |
| **OpenRouter** | 17 `:free` models (nemotron-3 120B, gpt-oss-20b, gemma-4-26b, cohere north-mini-code…) | 20 RPM, **50 req/day** (1,000/day with $10 deposited) | Shared free pools = correlated outages (your 429 storms) |
| **Kilo Code** | nemotron-3-ultra-550b, step-3.7-flash, 120b… | **200 req/hour, no API key, per IP** | `kilo-auto/free` router; prompts may be logged |
| **Cloudflare Workers AI** | llama-3.3-70b-fp8, gpt-oss-120b, gemma-4-26b | 10k neurons/day | Also free **BGE embeddings** (see §5.2) |
| **LLM7.io** | rotating catalog | anonymous: 1 RPS / 10 RPM / 500K tok/day; free token doubles it | No key needed at all |
| **Hugging Face** | router → thousands of models | $0.10/mo credits | Tiny but nonzero |
| **Ollama Cloud** | various | 5h-session + weekly limits | Free tier on ollama.com/v1 |
| **Puter** | "Free, unlimited" Claude (Fable/Opus/Sonnet/Haiku), GPT-5, Gemini, DeepSeek via puter.js / OAuth | fair-use, not documented | `opencode-puter-auth` plugin pattern; costs are absorbed by their cloud business — treat as opportunistic, not dependable |
| **GitHub Models** | GPT/Gemini/Llama samples | ~tens of req/day, model-dependent | Fine for evaluation, not for agents |

**Takeaway:** combined Layer-D capacity on a zero budget is roughly **20k+ requests/day across ~10 independent providers** with frontier-adjacent quality (Gemini 3.6 Flash, nemotron-3 120B, gpt-oss-120b, GLM-4.7-Flash, Mistral Medium 3.5). That is *more* daily throughput than your 5 web accounts under 5-hour quota cycles — with none of the anti-bot fragility. Family D should be the base of the pyramid, not the fallback.
---

## 3. Technical deep-dive: what "100% like an API" actually requires

An OpenAI-compatible endpoint is more than a URL shape. Below is the full surface, rated by whether the web-bridge pattern (Family A/B) can deliver it, informed by how the ecosystem's best implementations do it.

### 3.1 The compatibility surface, item by item

| Capability | API-routed model | Web bridge today | Can the gap close? |
|---|---|---|---|
| `POST /v1/chat/completions` non-stream | guaranteed | works (WebAI2API; you force `stream: True` because busy-workers reject non-streaming) | ✅ already there |
| Streaming (SSE chunks) | guaranteed | works (SSE interception; heartbeat keepalive comments in WebAI2API) | ✅ already there |
| `GET /v1/models` | exact model IDs | works, but **model identity is soft**: "gpt-thinking" today is whatever the web picker defaults to tomorrow | ⚠️ partially — model drift is inherent |
| Multi-turn / session | conversation state server-side | **solved by you**: conversationId pass-through + sticky worker + sessionCache | ✅ already there (your best work) |
| JSON mode / structured output | enforced by provider | prompt-level json_mode + fence stripping + kairos normalizer; Graphiti's `json_object` mode works this way | ✅ functionally, via prompt contract |
| Native `tools` / function calling | enforced by provider | **emulated**: DSML/XML prompt injection + stream sieve (skill-webAI2api, FreeGLMKimiAPI), or ReAct text loop (kairos `react_loop`) | ⚠️ works when the model follows the protocol; no guarantee on weak models |
| `temperature`, `top_p`, `seed`, `logprobs` | honored | mostly **ignored** by web UIs (WebAI2API passes only what the target supports; skill-webAI2api explicitly drops `seed`/`response_format`) | ❌ accept as lossy — your `litellm.drop_params` is the right posture |
| `max_tokens` / output caps | honored | not controllable; truncation risk (your GPT-4o bug) | ⚠️ mitigate, don't promise |
| **`POST /v1/embeddings`** | trivial | **does not exist anywhere in the web-bridge ecosystem** | ✅ closeable locally — see §5.2 (this is the Memory OS blocker) |
| Usage/token accounting | exact | estimated (kairos `costs.py` already estimates) | ⚠️ estimates only |
| Latency SLA | ~100ms–2s TTFB | 5–60s TTFB (typing simulation, page state, Turnstile ~42s worst-case on Camoufox) | ❌ structural |
| Concurrency | provider-scaled | 1–2 in-flight per browser account; queueing + failover needed | ⚠️ bounded by accounts and RAM |
| Availability | SLA-backed | site uptime + quota cycles + anti-bot + UI drift | ❌ structural |

**The honest formula:** *API-shape fidelity ≈ 95–100% achievable; semantic fidelity ≈ 85–95% (JSON mode, tools, sessions); parametric fidelity ≈ 50%; operational fidelity (latency/availability/concurrency) ≈ 10–30% of a real API.* "100% like an API" is therefore true at the SDK layer and false at the contract layer. Design kairos so the contract layer never *depends* on the bridge: the router already does this — lean into it.

### 3.2 Session lifecycle and account health (the hidden 80% of the work)

Every long-running web-bridge deployment converges on the same lifecycle machinery. The best reference implementations:

- **Login-once persistence**: Camoufox `userDataDir` per instance (yours: 5 named instances) or CDP-attach to a long-lived Chrome debug profile (openclaw-zero-token's Mode A/B) — one browser, your real logins, many tabs. On 8 GB RAM the CDP pattern is strictly better than 5 Camoufox processes (see §5.5 math).
- **Token/cookie renewal**: Family B tokens expire on the vendor's schedule (z.ai ~days, Kimi ~weeks). The GUI-renew pattern (skill-webAI2api's `config_tool.py` — "double-click, paste new cookie, done") is the right UX; FreeGLMKimiAPI documents browser-fallback renewal for z.ai when direct replay dies to anti-bot.
- **Multi-account pooling**: round-robin + per-account cooldown after failures (FreeGLMKimiAPI `auth.json`), least-busy scheduling + cross-worker failover (WebAI2API PoolManager — already yours). Add per-account quota-window tracking (z.ai's 5-hour cycle) so the router *predicts* exhaustion instead of discovering it.
- **Account hygiene**: dedicated accounts, no cross-account identity sharing, residential-grade IPs if proxying, human-paced request spacing. Every ban story in this space traces to volume + velocity, not to the automation itself.

### 3.3 The anti-bot arms race, current state

- **Browser half:** Camoufox (patched Firefox) and Patchright (patched Chromium) both still defeat *most* Cloudflare/DataDome rulesets in 2026; Camoufox costs 200MB+ RAM per instance and averages **42.49s** to clear a Turnstile challenge; in a 651-verdict benchmark across 31 Cloudflare targets, **nodriver (Chrome DevTools Protocol, no WebDriver) passed every gate cleanly** — relevant because your stack already speaks CDP-adjacent Playwright.
- **Network half:** TLS fingerprinting is the other gate — `curl_cffi`/`curl-impersonate` (and `got-scraping`, already in WebAI2API's deps) impersonate browser TLS stacks for Family-B direct replay. This is where z.ai's anti-bot bites direct requests — hence FreeGLMKimiAPI's browser fallback.
- **Challenge types:** Turnstile checkbox (your `CloudflareBypass.js` already pierces closed shadow-roots to click it), **PoW hashes** (DeepSeek's `create_pow_challenge` — solved in-process by skill-webAI2api's template: SHA256-prefix collision search, no external service), and invisible scoring (defeated only by good fingerprints + human pacing, i.e. Camoufox's whole value proposition).
- **The strategic reading:** the arms race is *stable enough* for personal-scale use — every family-A/B project above is operating today — but it is a treadmill. Hand-written adapters rot (your upstream's doubao breakage). The only exit from the treadmill is **generating adapters faster than they rot** (§5.4).

### 3.4 Resource reality on 8 GB RAM / no GPU

Measured ballparks: Camoufox/Firefox instance ≈ 200–450 MB steady, more during media; Chromium tab ≈ 150–300 MB; kairos (FastAPI + LiteLLM + Chroma) ≈ 300–500 MB; Neo4j Community ≈ 700MB–1 GB heap-capped; Ollama + 4B Q4 model ≈ 3–3.5 GB; local embedding model ≈ 100–200 MB.

The uncomfortable truth: **5 Camoufox instances + kairos + Neo4j + a local model does not fit in 8 GB.** Something must give. Three viable postures:

1. **CDP consolidation** (recommended): one Chromium (or Camoufox) with the 5 logins as tabs/profiles ≈ 1–1.5 GB total, driven via CDP. This is openclaw-zero-token's proven pattern.
2. **Family-B offload**: keep the browser only for sites whose anti-bot demands it (z.ai, ChatGPT); run cookie-replay adapters (no browser) for DeepSeek/Kimi/others.
3. **Hybrid sequencing**: 2 browser instances max, remaining providers via Family C/D, local model only as on-demand floor (swap Neo4j → FalkorDB, which you already scripted, saves ~500 MB).

### 3.5 Response-capture reliability (the difference between toy and tool)

The ecosystem's ranking of capture strategies, best→worst:

1. **Network interception with completion evidence** — arm `page.on('response')` (or CDP `Network.responseReceived`) *before* send, match POST/endpoint patterns, buffer the full SSE body, terminate on stream-end markers or the response's own completion event. Your claude_text.js and zai_text.js are here — this is the right pattern; the remaining bug is termination logic (§5.3).
2. **HAR-scoped replay** (Family B): once the endpoint/auth/payload is learned from a HAR, you talk HTTP directly — the browser is only needed for login and renewal.
3. **DOM mutation observation** — robust to endpoint changes, fragile to layout changes, expensive. Acceptable only as fallback (zai_text.js already treats it as such).

Supporting hardening already proven in your stack or the references: heartbeat keepalive for long generations (WebAI2API), randomized backoff (yours: 1.5–3.7s), dialog-aware dismissal, response validation with HTML/garble detection (kairos), `<think>` stripping, DSML tag stream-sieve for tool calls while streaming (skill-webAI2api's `tool_sieve.py`).

---

## 4. The reliability ceiling — an honest failure-mode matrix

Per-family expected behavior at personal scale (your scale: an agent harness + memory OS doing hundreds of calls/day):

| Failure mode | A: browser bridge | B: cookie replay | C: CLI-OAuth wrap | D: free tiers |
|---|---|---|---|---|
| Auth/session expiry | weeks–months (persistent profile) | days–weeks | months (OAuth refresh) | n/a (key) |
| Silent UI/protocol drift | **frequent** (every site redesign) | frequent | rare (CLI vendors version their protocols) | never |
| Anti-bot escalation | occasional (Turnstile/PoW — solvable) | **frequent** (TLS gating, z.ai today) | n/a | n/a |
| Quota throttling | per-account, 5h cycles (z.ai) | same | subscription limits + metered overage | published RPM/RPD |
| **Enforcement/ban risk** | moderate (ToS, personal scale rarely chased) | moderate | **high & demonstrated** (Anthropic Feb-2026 terms; GitHub Copilot abuse warnings; Windsurf trial farming) | none (it's the product) |
| Latency TTFB | 5–60s | 1–5s | 1–3s | 0.1–2s |
| Concurrency per account | 1–2 | 2–4 | CLI-dependent (often serial) | RPM-scaled, parallel |
| RAM cost on your laptop | 200–450 MB/instance | ~0 | ~0 (Go/Node process) | ~0 |
| Maintenance burden | high (adapters rot) | high (tokens + endpoints rot) | medium (releases track upstream) | none |

**Reading the matrix:** no single family wins. The system that behaves "100% like an API" is the one where *every row's worst cell is covered by another family* — which is precisely what a router with provider-diverse fallback chains buys you. Your kairos already has the router, the fallback chain, the mock floor, and the logging. What it lacks is (a) provider diversity done to current numbers, (b) the embeddings shim, (c) health/quota awareness, and (d) web-bridge hardening on the two known bugs.

**On ToS and ethics, said plainly:** web-chat bridging violates most providers' terms; at personal volume it is overwhelmingly *throttled* rather than banned (z.ai's peak-hour dialogs are throttling), but Claude/Copilot subscription-wrapping has active enforcement with real account losses. Practical hygiene: separate accounts, low and human-paced volume, never route anything you can't afford to lose through a subscription-wrapped bridge, and prefer Family D for anything production-shaped. This research documents the ecosystem as it exists; the risk ledger above is the part to keep re-reading.
---

## 5. The recommended architecture for kairos (8 GB / no GPU / zero cost)

### 5.1 The three-layer provider pyramid

One OpenAI-compatible surface (kairos' LiteLLM router, already running), three layers of suppliers, **provider-diverse chains** per agent role:

```
┌────────────────────────────────────────────────────────────────────┐
│  kairos LiteLLM router  :8000/v1  (single OpenAI-compatible face)  │
│  fallback chains per agent + health tracking + quota awareness     │
├────────────────────────────────────────────────────────────────────┤
│ LAYER 3 — SOTA ceiling (sparingly, per-task)                       │
│   WebAI2API bridge: claude_text, chatgpt_text, gemini_text,        │
│   deepseek_text, zai_text  (1–2 browser instances, CDP-consolid.) │
│   [optional] CLIProxyAPI if you ever hold a subscription           │
├────────────────────────────────────────────────────────────────────┤
│ LAYER 2 — workhorse (the daily driver, ~20k req/day free)          │
│   z.ai/bigmodel GLM-4.7-Flash (free, 200K ctx, 1 concurrent)       │
│   Google AI Studio Gemini 3.6 Flash (15 RPM / 1500 RPD)            │
│   NVIDIA NIM nemotron-3-super-120b (40 RPM / 10 000 RPD)           │
│   Groq gpt-oss-120b (30 RPM / 1000 RPD)                            │
│   Mistral Medium 3.5 free mode (~1 RPS) · Cohere trial             │
│   Kilo Code no-key free pool (200 req/h) · Cloudflare Workers AI   │
│   rule: never two providers from the same pool in one chain        │
├────────────────────────────────────────────────────────────────────┤
│ LAYER 1 — always-on floor (offline, no network, no key)            │
│   Ollama qwen3.5:4b / phi-4-mini (Q4)  +  local embeddings         │
│   replaces the mock provider as the deterministic fallback         │
└────────────────────────────────────────────────────────────────────┘
```

Sample chains (extend `config/agents.yaml`; the `openai/` + `api_base` pattern you already use):

- **thinker/reviewer** (needs reasoning + JSON): `GLM-4.7-Flash → Gemini 3.6 Flash → nemotron-3-120b → gpt-oss-120b → qwen3.5:4b`
- **coder** (needs best output): `bridge:claude → bridge:gpt-thinking → GLM-4.7-Flash → gpt-oss-120b → local`
- **researcher** (volume, snippets): `Gemini 3.6 Flash-Lite (30 RPM) → Groq compound → kilo-auto/free → local`
- **memory-OS extraction (Graphiti small_model)**: `GLM-4.7-Flash → gpt-oss-20b (Groq) → local` — cheap, structured-output-tolerant

Two rules make this durable: **(1) every chain crosses at least three independent providers** (your own shared-pool lesson, now codified); **(2) Layer-2 providers are first-class citizens, not fallbacks** — the bridge is the *exceptional* path for capability, not the default path for volume. This inverts your current traffic profile and simultaneously fixes the 429 storms, the peak-hours pain, and the RAM budget.

### 5.2 Closing the embeddings gap (unblocks the whole Memory OS)

No web chat sells embeddings; the bridge never will. Serve them locally — zero cost, zero rate limit, better than API for your scale:

- **Model:** `BGE-small-en-v1.5` (384-dim, ~130 MB RAM, 50–200 embeddings/s on CPU) or `BGE-M3`/`nomic-embed-text` (768-dim) if you want one model for code+prose.
- **Serving options, pick one:**
  1. **Ollama embeddings** — `OLLAMA_HOST=:11434`, model `nomic-embed-text` (768-dim) — it already speaks `/v1/embeddings`; zero new services if Ollama runs anyway.
  2. **fastembed + a 30-line FastAPI shim** — ONNX runtime, no PyTorch, ~150 MB; expose `POST /v1/embeddings`, mount on the kairos FastAPI so there's one process fewer.
  3. **Cloudflare Workers AI free BGE** (10k neurons/day) as a remote backup.
- **Graphiti wiring** (from your own `GRAPHITI_API_NOTES.md`): `OpenAIEmbedder(config=OpenAIEmbedderConfig(base_url="http://localhost:11434/v1", embedding_model="nomic-embed-text", embedding_dim=768, api_key="ollama"))` — done, the Memory OS is now fully self-hosted on the same router fabric.

### 5.3 Hardening the two known web-bridge bugs (concrete designs)

**zai_text.js peak-hours dialog (the 4–13-retry pain):**
1. Add a **dialog-aware retry path** that does *not* re-navigate: detect the peak-hours/congestion dialog (selector or text match: 繁忙/高峰/peak/busy), dismiss with `Escape`, verify the prompt is still in the ProseMirror input, press send again. This mirrors your manual workaround at ~1s/retry instead of ~8–15s/reload.
2. Raise `MAX_RETRIES` to ~12 with jittered backoff *only for the dialog-dismiss path* (cheap now), keep 5 for hard failures.
3. Add **quota-cycle awareness**: z.ai free web runs 5-hour quota windows; log failures-per-window per account and expose it so the kairos router can preemptively drain z.ai from chains during your local peak hours (IST evening) — the failure is *predictable congestion*, so route around it on a schedule, not after the fact.
4. Longer term, for **agent mode** specifically (chat.z.ai's powerhouse you want): model-picker + mode-toggle automation plus completion-capture already exist in your adapter; the missing piece is only the retry state machine above.

**chatgpt_text.js long-output truncation:**
1. Replace idle-timer termination with **completion evidence**: prefer the network response's own end (`response.finished()` / `Network.loadingFinished` via CDP) or in-stream terminal markers; use the idle timer only as a safety net with a much longer, activity-proportional window (e.g. `max(90s, 3× median inter-chunk gap so far)`).
2. Post-validate completeness in the adapter *and* the kairos normalizer: unbalanced code fences, unterminated JSON, missing terminal punctuation → treat as truncation and retry once with "continue from: <last 200 chars>" appended.
3. Keep the heartbeat keepalive — it has already prevented mid-stream client timeouts.

### 5.4 The strategic bet: auto-generated adapters (the "schema master" move)

`snake-aabb-wtf/skill-webAI2api` proves the pattern: **adapter as generated artifact, not hand-written code.** Feed it a HAR capture of *any* chat site; an agent scores candidate endpoints, extracts auth/payload/SSE framing (even WebSocket and PoW), and emits a working FastAPI adapter. Its own limits (text-only, no json_mode) are exactly the parts you already solved generically in kairos (json contract at the prompt level, normalizer, validation).

This is where kairos has an unfair advantage: **you already own an agent harness with tools, logging, and HITL.** Concretely:

1. Add a `har_capture` tool + an `adapter-forge` workflow: user records 60s of traffic on a new site (F12 → HAR), kairos agent runs the HAR-scoring heuristics (port skill-webAI2api's `har_parser.py` scoring table — POST +50, `messages` array +40, SSE content-type +30, …), generates `adapter.py` + tests, and registers it in the bridge as a Family-B provider (cookie replay) or Family-A (browser) if anti-bot demands.
2. **Drift detection**: when a provider's failure rate spikes (your Phase-9 health tracking), the forge re-runs — capture a fresh HAR, diff endpoint/auth/payload structure, regenerate. Adapters become *data*, refreshed like tokens.
3. This directly generalizes your Graphiti schema-master research: same loop — observe → induce structure → validate → evolve. Adapters are schemas over private APIs; nobody in the ecosystem has yet fused this with an agent harness that can *run* the loop autonomously. kairos can be first.

Near-term candidates for the forge, in value order: Qwen intl (upstream refuses to support it — #118), Kimi web (K2 thinking, free), NotebookLM (reference: `teng-lin/notebooklm-py`), Perplexity free (reference: `perplexity-webui-scraper`), Grok web.

### 5.5 What NOT to do (hard-won negatives)

- **Don't make CLI-OAuth bridges load-bearing.** Anthropic's Feb-2026 terms + metered-usage repricing is the template; GitHub's Copilot abuse warnings are live. If you ever use Family C, isolate it to a named chain you can unplug in one line.
- **Don't run 5 Camoufox instances + Neo4j + Ollama simultaneously** on 8 GB — consolidate to CDP-attach (§3.4), and prefer FalkorDB when the Memory OS runs alongside browsers.
- **Don't extend the router into a second project** (CLIProxyAPI is excellent but it's another server to babysit); extend the LiteLLM fabric you already have — your fallback chains, logs, and mock floor are competitive features, not debt.
- **Don't chase DOM scraping** where SSE interception exists; DOM selectors are the fastest-rotting artifact class in this entire space.
- **Don't revive DuckDuckGo-ai-chat** (your call, and correct — the lineage is dormant and the model menu is stale).
- **Don't over-invest in defeating anti-bot for its own sake** — Turnstile clicking + PoW solving + TLS impersonation cover ~everything at personal scale; beyond that you're fighting invisible scoring systems that only human-paced, low-volume behavior satisfies.

---

## 6. Integration blueprint: kairos ↔ bridge ↔ Memory OS on one fabric

```
                        ┌─────────────────────────────┐
                        │  kairos FastAPI :8000       │
   TUI / GUI / TG ─────►│  LiteLLM router  /v1/*      │◄──── Graphiti Memory OS
   (HITL, /btw, cron)   │  health + quota tracking    │      (OpenAIGenericClient
                        │  embeddings shim (§5.2)     │       + OpenAIEmbedder,
                        └──────┬──────────────┬───────┘        both pointed here)
                    Layer 3    │              │ Layer 1+2
              ┌────────────────┘              └───────────────┐
              ▼                                               ▼
   WebAI2API :3006/v1                          Ollama :11434/v1  +  free APIs
   (5 adapters, CDP-consolidated,              (qwen3.5:4b, nomic-embed)  (GLM/Gemini/
    conversationId affinity, json_mode)                                     NIM/Groq/Mistral…)
```

The Memory OS then closes the loop you described in your notes: every bridge conversation (already carrying `conversationId` continuity) becomes an **episode** — `add_episode` with the chat transcript, the agent name, and the project group id — so the memory pool unifies web chats, kairos runs, and research dumps in one bi-temporal graph, feeding the wisdom pool. Nothing in that pipeline needs a paid API anywhere: extraction runs on GLM-4.7-Flash/gpt-oss, embeddings run locally, Neo4j/FalkorDB runs in Docker.

Config sketches (matching your existing files):

```yaml
# config/agents.yaml — provider-diverse chains (excerpt)
thinker:
  primary:  {model: "openai/glm-4.7-flash",  api_base: "https://open.bigmodel.cn/api/paas/v4", api_key: "${ZHIPU_KEY}"}
  fallback: [{model: "gemini/gemini-3.6-flash"},                      # LiteLLM native, AI Studio key
             {model: "openai/nvidia/nemotron-3-super-120b-a12b", api_base: "https://integrate.api.nvidia.com/v1"},
             {model: "openai/qwen3.5:4b", api_base: "http://localhost:11434/v1"}]
coder:
  primary:  {model: "openai/claude-bridge", api_base: "http://localhost:3006/v1"}   # sparingly
  fallback: [{model: "openai/glm-4.7-flash", api_base: "https://open.bigmodel.cn/api/paas/v4"},
             {model: "openai/gpt-thinking", api_base: "http://localhost:3006/v1"},
             {model: "openai/qwen3.5:4b", api_base: "http://localhost:11434/v1"}]
```

```bash
# .env — Memory OS on the same fabric
OPENAI_BASE_URL=http://localhost:8000/v1        # kairos router (chat)
EMBEDDING_BASE_URL=http://localhost:11434/v1    # or the shim
EMBEDDING_MODEL=nomic-embed-text; EMBEDDING_DIM=768
STRUCTURED_OUTPUT_MODE=json_object              # bridge path; json_schema on Layer-2 natives
```

---

## 7. Ranked action plan

| # | Action | Effort | Payoff |
|---|---|---|---|
| 1 | **Embeddings shim** (Ollama `nomic-embed-text` or fastembed FastAPI) + wire Graphiti to it | 0.5 day | Unblocks the entire Memory OS; removes the last API-shaped dependency |
| 2 | **Layer-2 provider-diverse chains** in `agents.yaml` with current free-tier keys (GLM-4.7-Flash, AI Studio, NIM, Groq, Mistral, Kilo) | 0.5 day | Kills 429 storms; ~20k req/day free; most calls stop needing the browser |
| 3 | **zai_text.js dialog-aware retry** (no-reload, ESC+resend, quota-window logging) | 1 day | Removes your single most painful manual intervention; makes agent mode viable |
| 4 | **chatgpt_text.js truncation fix** (completion-evidence termination + completeness validation) | 1 day | Long coding outputs stop getting cut |
| 5 | **Health & quota tracking → router** (your Phase 9): per-provider failure rate, RPM/RPD counters, z.ai 5h-window state; expose `/router_status` | 1–2 days | Chains start *predicting* failures instead of reacting |
| 6 | **CDP consolidation**: replace 5 Camoufox instances with 1 attached browser (openclaw pattern) | 1–2 days | ~1.5–2.5 GB RAM freed; room for Neo4j + Ollama to coexist |
| 7 | **Adapter-forge pilot**: port `har_parser.py` scoring into a kairos tool; forge one new provider (Qwen intl) end-to-end | 2–3 days | The strategic moat — adapters become renewable; kairos becomes the first harness that mints its own providers |
| 8 | **Emulated tool-calls on the bridge** (DSML/StreamSieve pattern) if tool-loop phase needs bridge models | 1–2 days | Claude/GPT via bridge become full citizens of `route_with_tools` |
| 9 | *(Optional)* CLIProxyAPI as an isolated Layer-3 chain if you ever buy a subscription | 0.5 day | Legitimate Claude/GPT/Gemini CLI throughput — but pluggable, never load-bearing |

Order matters: 1–2 make the system sustainable within a day; 3–4 fix the bleeding wounds; 5–6 make it self-managing; 7 is the differentiator.

---

## 8. Sources

**Your repos (inspected directly):** `toadsage01/WebAI2API` (fork of foxhui/WebAI2API v3.0.0, +1236/−688 vs upstream), `toadsage01/myforge` (kairos: LiteLLM router, agents.yaml chains, journey notes, notes0/notes2), `toadsage01/temporal-graph-Memory-OS` (Graphiti API notes, provider requirements).

**Ecosystem repos (cloned & read):** foxhui/WebAI2API (1,335★, stale 2026-07-10, issues #30/#114/#118/#121/#123); router-for-me/CLIProxyAPI (51,260★); lidge-jun/opencodex (14,188★); justlovemaki/AIClient2API (8,766★); linuxhsj/openclaw-zero-token (5,172★); ericc-ch/copilot-api (4,116★); BenedictKing/ccx (3,972★); dwgx/WindsurfAPI (2,966★); lanqian528/chat2api (3,806★, dormant); Amm1rr/WebAI-to-API (1,364★); RockChinQ/free-one-api (899★); mirrorange/clove (772★); teng-lin/notebooklm-py (19,245★); sums001/Windows-Copilot-API (1,236★); CloudWaddie/LMArenaBridge (405★); zhalice2011/ProxyLLM (408★); henrique-coder/perplexity-webui-scraper (125★); jamie950315/pplx-proxy (22★); ForgetMeAI/FreeGLMKimiAPI (69★); xiaoY233/Kimi-Free-API (60★); snake-aabb-wtf/skill-webAI2api (32★); Kriswd/webllm-gateway (31★); madderscientist/WebAI2API (26★); nettee/gemini-cli-proxy (152★); youssefvdel/qwengate (190★); AprilNEA/BYOKEY (130★); PAIArtCom/Clipal (147★); xtekky/gpt4free (66,673★); mnfst/awesome-free-llm-apis (free-tier tables quoted).

**Web research (Sept 2026):** Anthropic third-party OAuth ban coverage (Feb 19–20, 2026) and metered-extra-usage reports (Apr 7, 2026); OpenCode issue #6930 (Jan 5, 2026 ban report); GitHub Copilot abuse-detection notice (copilot-api README) and Copilot Pro trial pause (Apr 2026); z.ai FAQ (5-hour quota cycles), GLM-5.2 API rate-limit incident (Jun 17, 2026), GLM Coding Plan launch (Jun 13, 2026), docs.z.ai pricing (GLM-5.3-Flash limited-time free); Patchright-vs-Camoufox efficacy and Camoufox 42.49s Turnstile / 200MB figures (Apr–May 2026); nodriver 651-verdict Cloudflare benchmark; Puter free Claude/GPT tutorials and opencode-puter-auth (May 2026); OpenRouter free-tier 50→1000 RPD rules (fireworks.ai review, Mar 2026); free-embedding landscape (Eden AI 2026; self-hosted BGE/E5 on 8 GB CPU rankings); local-model picks for 8 GB no-GPU (Qwen3.5:4b, Phi-4-mini, Qwen3-Coder-8B).

---

*Next iterations if useful: (2) adapter-forge design doc (HAR schema + generation contract + drift tests), (3) z.ai agent-mode automation spec, (4) provider health-tracking schema for the router. This file is research only — no code was changed in any repo.*
