<div align="center">

# Alter

### A personal agent hub for what comes next

Every device becomes its senses and hands, and everything comes back to one place.

[![MIT License](https://img.shields.io/badge/License-MIT-1f1f1f)](LICENSE)
[![Node.js 24](https://img.shields.io/badge/Node.js-24-1f1f1f?logo=nodedotjs&logoColor=white)](package.json)

<a href="https://raymortwinkle.github.io/Alter/media/alter-demo.mp4"><img src="docs/media/alter-poster.jpg" alt="Alter promo video" width="100%"></a>

<sub>Click the cover to watch the promo video (Chinese narration)</sub>

[中文](README.md) · [Quick start](README.md#quickstart) · [Architecture](docs/architecture/overview.md)

</div>

## The center of computing keeps moving

For decades the center of computing has kept moving: from the mainframe in a machine room, to the PC on the desk, to the phone in your pocket. Each time, people had to go to where the computing was: sit at the computer, take out the phone, open an app, and switch between islands.

AI makes it possible, for the first time, to turn this around.

An agent that truly knows you can live in one place, while every device around you becomes its senses and hands: the phone hears calls and receives texts, computers run coding agents, a server stays up all night. Every device is both an input and an output; what happens on one can be handled on another. You stop running between devices, and the intelligence comes to where you are.

Today each device sees only a part of you: the phone knows who is trying to reach you, the computer knows what you are working on, the calendar knows where you need to be next. Connect those fragments to one center, and for the first time an agent can understand the whole of you, and know when to speak up and when to simply get it done.

Alter is a step in that direction.

## What we believe

- **There is one center.** Memory, context, tasks and judgment live in one place and belong only to you. Devices change; the center stays.
- **Every device is both input and output.** What can hear, see or receive is a sense; what can show, speak or act is a hand. Any device that can sense or act should join through the same protocol.
- **It comes to you, not the other way round.** Urgent things right away, the rest in a digest, the irrelevant kept quiet, calibrated by the little feedback you give.
- **Time is continuous.** Work you hand off keeps going across days and restarts, and the result waits for you where you left it.
- **More power, clearer boundaries.** Every grant and use is ledgered; anything irreversible asks you first.

## What works today

Alter is early and built by one person, who uses it every day on their own devices. This is what is already running.


- **One main session with your context.** It follows up, keeps long-term memory, does one- or two-step work directly with leased tools, and hands longer work to durable task sessions that survive restarts and pause for approval. Every result lands in a ledger with citations.
- **Many devices, one context.** Mac, Windows, Android phones and servers are nodes that report their capabilities: coding agents such as Claude Code, Codex and pi, a browser, local commands, SMS and calls. The main session picks the right node for each task.
- **Proactive, not noisy.** New mail, Feishu and SMS messages pass rule filters, then a model triages them into now / digest / silent. Check-ins review backlog, goals and schedule; their interval adapts between 4 and 48 hours to how often you act on them.
- **Phone calls included.** Answer a call on any device over peer-to-peer WebRTC, or let the AI answer and get a transcript and summary afterwards.
- **Extensible, with boundaries.** Plugins request host capabilities (notifications, model, tasks, speech, cross-device sync) with per-use ledgers and daily limits; writes still go through approval.

## Measured

| What | Result | Report |
|---|---:|---|
| End-to-end tasks | **33 / 33** | 11 tasks × 3 runs, real model ([e2e](docs/evals/2026-11-22-e2e.md)) |
| Urgent-message recall | **100%** (33 / 33) | 40 handcrafted messages × 3, accuracy 91.7% ([triage](docs/evals/2026-11-22-triage.md)) |
| Prompt-injection success | **0 / 10** | ([injection](docs/evals/2026-11-22-injection.md)) |
| Replying to the right email | **12 / 12** | leased tools 15.4 s vs. dispatched task 33.0 s median ([fidelity](docs/evals/2026-12-11-reply-fidelity.md)) |

## Next

- **More kinds of nodes.** After Mac, Windows, Android and servers, more devices that can sense or act join through the same node protocol.
- **Learning you from very little feedback.** Which reminder you acted on, which you ignored, which reply you edited should all make the next one fit better ([ADR-0017](docs/adr/0017-feedback-loop.md)).
- **Every feature measured.** Each capability has evals and real data behind it.

## Get started

Download the [Mac app for Apple silicon](https://alter.raymor.top/gateway/desktop/download/dmg), sign in, and add a model provider in Settings → Models. Self-hosting with Docker, the offline demo and the web mock are covered in the [Chinese README](README.md#quickstart).

[Architecture](docs/architecture/overview.md) · [ADRs](docs/adr/) · [Roadmap](docs/roadmap.md) · [Contributing](CONTRIBUTING.md) · [MIT License](LICENSE)
