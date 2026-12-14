# 📜 Lumina Coding Style, Conventions & Philosophy

Welcome, developer or AI agent! This codebase is governed by a strict set of architectural philosophies, coding standards, and operational behaviors. Every contribution you make must strictly adhere to these principles to maintain Lumina's extreme efficiency, reliability, and beauty.

---

## 🌌 The Scout Rule (Core Directive)
> **"Always try to leave the codebase better than it was before."**

Every time you modify a file, run a test, or implement a feature, identify at least one small way to leave the surrounding code cleaner, more robust, or better documented. In addition:
* **Immediate Fixes**: If you identify a defect or a design flaw in the course of your work, and the fix is simple and quick, perform the fix immediately.
* **Tech Debt Logging**: If the fix is complex or requires extensive architectural changes, do not let it pass silently; document it explicitly in the **Tech Debt / Backlog** section in the documentation.
* **General Cleanup**: Improve comments, add typing guards, eliminate redundant variables, or standardise spelling normalizations wherever possible.

The improvement record is part of the product: record reusable lessons in these
conventions and update the roadmap for changed direction, risks or milestone
acceptance. Link supporting evidence, not duplicate result histories. Functional clarity, explicit
effects and teachable composition are requirements in their own right.

---

## 🧭 The Nine Maxims

### 1. Extensible & Trouble-free Maintenance
The codebase must be easy to modify and troubleshoot. Follow best practices for writing *Clean Code*:
* Leverage modern language features (e.g., JS ES6+, async/await, optional chaining, array methods) to keep logic clean and require fewer tokens to grasp and update.
* Avoid convoluted control flows. Keep functions focused on a single responsibility.
* Write informative logging that exposes *just enough* telemetry to trace errors without flooding standard output.

### 2. Declarative & Functional Over Imperative
Always prefer declarative and functional programming styles to imperative loops and mutable state:
* Avoid writing traditional `for` or `while` loops when `map`, `filter`, `reduce`, `every`, `some`, or `find` can do the job more clearly.
* Use pure functions where possible to make operations predictable and easy to unit test.
* Consider functional utility libraries (e.g. `lodash/fp` or `ramda`) if complex transformations are needed, but only if they produce more elegant, readable, and compact code than standard ES6 functional methods.

**Recurring quality story (trial):** After four other roadmap stories are
completed, make the fifth a focused readability and functional-design sweep.
Review recent changes and simplify a demonstrated hotspot when worthwhile; reuse
relevant tests and record the outcome in Workboard. Count completed stories,
not commits or release increments, from the closure of the current sweep. This
does not defer urgent fixes or replace review on ordinary changes. At closure,
leave the next sweep as a backlog card with its due threshold; use the existing
board rather than a separate counter or scheduler.

### 3. Smart Library Selection
Before writing complex custom helper functions or widgets:
* Research and consider if there is a sufficiently mature, lightweight, and actively maintained library available that solves the problem.
* Balance library imports against our strict resource constraints (e.g. keep memory under 80MB on the client). Avoid heavy, bloated NPM imports that introduce security risks or high CPU load.

### 4. SOLID Design & Small Commits
* **Single Responsibility Principle (SRP)**: Keep classes, modules, and files small and dedicated to a single concern.
* **Open/Closed Principle (OCP)**: Design modules to be open for extension but closed for modification.
* **Liskov Substitution Principle (LSP)**: Maintain interface consistency across subclasses or mock equivalents.
* **Interface Segregation Principle (ISP)**: Avoid bloated interfaces; break them into smaller, client-specific contracts.
* **Dependency Inversion Principle (DIP)**: Depend on abstractions (interfaces) rather than concrete implementations.
* **Commit Boundaries**: Keep files from growing too large. Commits should ideally contain **no more than 4 files and 300 Lines of Code (LOC)** to ensure they are readable and easily reviewable.

### 5. Continuous & Automated Testing
* Write comprehensive tests for *every* substantive change you make.
* Ensure both unit-level behavior (such as keyword tagging and selectors) and API endpoints are covered.
* Run checks covering the affected behavior before acceptance; use wider suites when the change or risk warrants them. Reuse relevant evidence, never a known failure.

### 6. Zero Private Information Leaks
* Maintain absolute privacy and security.
* Double-check that no API keys, credentials, local paths, emails, personal coordinates, or private configurations are ever committed to version control.
* Use environment variables via `process.env` (configured through `.env` files, which must remain in `.gitignore`) for all external service integrations.

### 7. Anti-Overengineering Mandate
* Similarly to the Scout Rule, proactively work to reduce complexity in existing structures.
* Any proposed increase in complexity (e.g., introducing a new database, state manager, or orchestration layer) must be thoroughly justified, with alternative options researched and documented first.
* Keep solutions as simple, direct, and readable as possible.

### 8. Well-Known Architectural Patterns
* Maintain clear and standard boundaries between frontend and backend, state layers, controllers, and utility files.
* Use modular folders and common layout files. Be prepared for expanding the application to support new features, widgets, or smart integrations in the future.

### 9. Documentation First
* Keep all documentation, including `AGENTS.md` and inline comments, accurate and up-to-date.
* When changing a system behavior or adding an endpoint, immediately reflect the change in the developer guides to make it seamless for the next AI agent or developer to proceed.

---

## Interaction design and progressive disclosure

Design the common journey before the exceptional action: establish interaction
frequency, visual hierarchy and the compact default before implementing controls.
Occasional editing should not dominate browsing. Use discoverable progressive
disclosure with visible saved/draft/error cues, accessible focus and no silent
loss of work. Review both compact and expanded layouts on narrow screens and
portrait pairs, not just functional success. Record rationale and acceptance in
the product roadmap; tests alone do not establish a good interaction design.

## Roadmap and complexity discipline

Roadmaps own design; an optional tracker owns only its commissioned queue. The
designated maintainer retains scope and acceptance; Git/tests/reviews prove results.
The Beads-specific queue steps below apply when Beads is used.

1. **One owner per truth.** `ROADMAP.md` owns product priorities/feedback/deferrals;
   `FUNCTIONAL_REFACTOR_ROADMAP.md` owns engineering direction/milestones.
   When used, Beads owns queue state/dependencies/claims. Keep one acceptance record linked
   to tests/review/commits; indexes and memory point there. Keep enduring guidance
   here when useful and private setup/recovery in ignored agent notes.
2. **Commission once.** Ground scope/exclusions; create meaningful outcomes,
   acceptance, priorities, real prerequisites and native owner/spec links under
   one batch label. Prefer native graph import; independent-task Markdown remains
   valid. Verify returned IDs/graph; inspect unknown writes, never replay blindly.
   Don't import the backlog, taskify trivial actions or invent dependencies.
3. **Resume, then select.** Recover scoped in-progress issues and actual native
   runs/results before claiming. New work uses batch/type-scoped atomic
   `ready --claim`, one result; its full brief needs no separate show/ready cycle.
   Explicit user order/exclusions outrank sorting: narrow eligible selection,
   not fake edges. Expired leases/empty ready lists prove neither stopped work
   nor completion. Renew only verified work; no automatic reclaim.
4. **One capable executor.** Prefer direct execution; delegate implementation for
   concrete isolation, continuity, parallelism or capability benefit, not relay.
   One active writer per checkout; independent review is read-only. The designated
   coordinator owns shared-queue updates and acceptance. Native sessions own execution/results;
   background progress requires an authorized native continuation. Follow the
   owner/spec link; update it for real handoffs/broken links, not phase notes.
   Claims aren't process liveness or authority to overlap writers.
5. **Reconcile changes.** Put discoveries/feedback in their existing roadmap
   location with rationale, scope impact and acceptance; merge duplicates and
   distinguish proposals/deferrals. Update affected briefs/dependencies before
   dispatch. Revisit changed sections, not full history every step; reconcile at
   a safe boundary without silently preempting work or expanding scope.
6. **Accept and close.** Rejections stay open through repair, required checks and
   independent review. After exact-candidate acceptance and scoped commit, normal
   `close --suggest-next` uses explicit ID/evidence links; suggestions don't
   authorize outside work, and the next claim stays batch-scoped. Never use
   `batch close`, forced closure or unfiltered `close --claim-next`. Verify all
   selected outcomes, backup and task-owned cleanup; stop their continuations.
   Empty ready is neither completion nor another commission.

   **Release-space closure:** capture only data actually needed for recovery.
   Keep a coherent current data recovery point instead of accumulating routine
   old-version snapshots; preserve independent backups, unique user data and
   unresolved decisions. Keep a replaced recovery point only until its replacement
   is verified. Reflinks save space but are not independent backups. At closure
   remove task-owned restore rehearsals, temporary builds, dependencies and
   worktrees once useful evidence is recorded. No cleanup daemon or persistent
   index is required.
7. **Capture once, budget honestly.** Issue plus linked evidence satisfy per-step
   continuity. Roadmaps capture decisions/risks/milestones; conventions capture
   enduring practices.
   Report commit subject, roadmap movement, result and next action, not copied
   histories. Use native scoped counts and lint new/changed briefs once; inspect
   warnings even at exit0, and don't mistake field presence for acceptance.
   Reuse the existing harness/gauge and normal receipts to assess coordination;
   no invented ROI, monitoring framework, controller, watcher or shadow ledger.
   New machinery needs a concrete unmet need, simpler alternative, owner, tests
   and rollback. Keep one orchestrator/checkout/store; tiny linear work can omit
   Beads. Simplify or retire it if administration exceeds the work it removes.

### Execution and handoff

Every coding or code-review delegation, including a follow-up in the same
retained session, includes the complete standing functional-programming prompt
from AGENTS.md, together with the relevant brief, baseline and execution/
publication limits, so no agent loses the primary quality objective. Direct work
reads and applies the same prompt.
Do not substitute ceremony for clear, compositional, tested code.

### Candidate verification

Start contract work with unsafe consumers in the existing fixtures: raw mutable
projections, grouped discriminants and inferred extra fields must not gain false
canonical guarantees. Keep untrusted values unknown; improve coherent
producer/consumer seams, not every helper or a diagnostic-count target.

Bind checks to the exact candidate (commit plus diff), runtime, dependencies and
relevant test/config inputs. Reuse relevant passing test and lint results across
handoffs; a turn ending or new reviewer alone doesn't require another run.
The coordinator inspects the complete diff/binding; independent review adds adversarial
probes, not a duplicate workflow. Repairs rerun affected checks; use broader
suites when the change or risk warrants them. Record test and review outcomes once;
retain detailed failure evidence only while an issue is open, and remove
task-owned artifacts at closure. Relevant input changes, failures or uncertain
coverage invalidate checks. Matching task IDs alone never justify reuse.

Git and the PR or test run normally identify the candidate. The optional
[candidate-evidence helper](./docs/DEVELOPMENT_EVIDENCE.md) can capture a manifest
for uncommitted or isolated inputs when needed; it is not an acceptance gate.
Prefer coherent risk-based review boundaries, not one review per commit or a
duplicate full-suite run per handoff.

Documentation-only edits may reuse accepted application checks after verifying
unchanged executable/test/config inputs and that changed documents aren't
test/build inputs; validate diff, links and instruction consistency instead.
Release, live rollback, physical-device and security gates remain unchanged.

### Git branches and publication

Keep `main` as the reviewed public history. Use a maintained development branch
and short-lived task branches only when useful; each active branch or worktree
should have a clear owner and purpose. After integration, remove obsolete branches
only when their work and recovery needs are accounted for. A clean Git status
does not establish that a worktree's ignored data or evidence is disposable.

Push with an explicit destination ref. Before publishing, review the exact source,
commit metadata and diff for private data, verify relevant behavior, and preserve
work already present on `main`. If development has a separate private history, a
reviewed source snapshot based on public `main` can avoid publishing that history;
record its source revision and verification. Equal source trees do not imply shared
commit ancestry. Do not rewrite published history as a routine sync method.

Use an owned, verified commit identity when linking to an account, or a neutral
non-GitHub `.invalid` identity for project automation. Do not invent
`users.noreply.github.com` addresses: they can belong to someone else. Source
publication does not replace the project's live-release provenance and recovery
checks.

## 🤖 Mandatory AI Agent Behaviors

As an AI agent, you must execute the following procedures without exception:
1. **Atomic & Structured Commits**: Commit changes continuously as separate logical steps rather than doing a massive single commit at the end.
2. **Hardened Error Boundaries**: Wrap OS integrations, system-level execution calls (DBus, pactl, CPU governor commands), and file reads/writes in robust `try/catch` handlers with fail-safes.
3. **No Infinite Loops**: Never allow skips, state transitions, or socket synchronizations to trigger recursively without rate limits or counter bounds.
4. **Pre-flight Check**: Follow [candidate verification](#candidate-verification); required checks must cover the candidate, not merely a previous task result.
5. **No Unplanned Browser Installations**: Run browser tests in the project’s documented target environment. Do not install browsers or system dependencies on a separate controller or shared host without authorization.
6. **Stop and Ask If Lost**: If you suspect you are lost, encounter an environmental mismatch, or feel any ambiguity about your execution location, you **must stop immediately and ask the project maintainer for clarification**. Do not proceed with high-risk assumptions.
7. **Do Not Run Deployment / Backup Scripts Through an Active Mount**: When this workspace is mounted directly from the target host, edits already apply there. Do not run copy, sync, or backup scripts that duplicate project files; they can corrupt the mount or overwrite live configuration.
