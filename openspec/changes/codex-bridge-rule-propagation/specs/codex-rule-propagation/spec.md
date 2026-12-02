## ADDED Requirements

### Requirement: Dual-layer Antigravity rule propagation
The system SHALL propagate Antigravity rules to local `codex-cli` invocations using a dual-layer architecture combining native Codex document fallback and dynamic prompt injection.

#### Scenario: Native project GEMINI.md fallback on exec and review
- **WHEN** `codex_exec` or `codex_review` runs with rule injection enabled
- **THEN** `codex-runner` SHALL append `-c` with `project_doc_fallback_filenames=["GEMINI.md"]` to the `codex-cli` argument list without modifying `~/.codex/config.toml`

#### Scenario: Native fallback disabled when rule injection is turned off
- **WHEN** rule injection is disabled via global config `autoInjectRules: false` or per-call parameter `inject_rules: false`
- **THEN** `codex-runner` SHALL NOT inject dynamic rule blocks and SHALL NOT append `project_doc_fallback_filenames`

---

### Requirement: Automatic discovery of always_on rules and explicit conditional rules
The system SHALL automatically discover `always_on` rules from project and global Antigravity rule directories, and SHALL support explicit selection of conditional rules via the `rules` parameter.

#### Scenario: Auto-discover project and global always_on rules
- **WHEN** `codex_exec` or `codex_review` runs in a workspace `cwd` with rule injection enabled
- **THEN** `rule-resolver` SHALL scan `.agents/rules/*.md` and `.agent/rules/*.md` (from `cwd` up to the Git root, or `cwd` alone if not a Git repo) and `~/.gemini/config/rules/*.md`, and SHALL automatically include rules whose frontmatter `trigger` is `always_on` (or standalone `.md` rule files without a `trigger` field)

#### Scenario: Conditional rules are not auto-injected unless explicitly requested
- **WHEN** a rule file has frontmatter `trigger: glob`, `trigger: model_decision`, or `trigger: manual`
- **THEN** `rule-resolver` SHALL NOT auto-inject it during automatic scanning, and SHALL include it only when its name is passed in the `rules` array parameter

#### Scenario: Project rule overrides global rule with the same name
- **WHEN** both project and global rule directories contain a rule with the same normalized name
- **THEN** `rule-resolver` SHALL select the project rule and deduplicate the global rule

#### Scenario: Unknown rule name passed explicitly
- **WHEN** the caller passes a rule name in `rules` that cannot be found in project or global rule directories
- **THEN** `rule-resolver` SHALL record it in `missingRules` without failing the Codex task

---

### Requirement: Global GEMINI.md deduplication and fallback
The system SHALL avoid duplicating global instructions when `~/.codex/AGENTS.md` already exists, and SHALL fall back to global `GEMINI.md` only when `~/.codex/AGENTS.md` is missing or empty.

#### Scenario: Skip global GEMINI.md when Codex AGENTS.md exists
- **WHEN** `~/.codex/AGENTS.md` (or `$CODEX_HOME/AGENTS.md`) exists and contains non-whitespace content
- **THEN** `rule-resolver` SHALL skip `~/.gemini/config/GEMINI.md` and `~/.gemini/GEMINI.md`

#### Scenario: Fallback to global GEMINI.md when Codex AGENTS.md is absent
- **WHEN** `~/.codex/AGENTS.md` does not exist or is empty, and `~/.gemini/config/GEMINI.md` (or `~/.gemini/GEMINI.md`) exists with non-whitespace content
- **THEN** `rule-resolver` SHALL include that global `GEMINI.md` in the dynamic rule set with lower priority than project rules and mark `globalFallbackUsed: true`

---

### Requirement: Tiered budget injection (inline with path fallback)
The system SHALL inline small rule bodies into the prompt for reliable adherence and degrade oversized or over-budget rules to read-only file paths.

#### Scenario: Inline rules within per-rule and total byte budgets
- **WHEN** a resolved rule body (with YAML frontmatter stripped) is at most 4096 bytes and adding it keeps total inlined bytes at or below 12288 bytes
- **THEN** `rule-resolver` SHALL inline the rule body into the injected rules section of `finalPrompt`, prioritizing project rules before global rules

#### Scenario: Degrade oversized or over-budget rules to read-only path references
- **WHEN** a resolved rule body exceeds 4096 bytes or would cause total inlined bytes to exceed 12288 bytes
- **THEN** `rule-resolver` SHALL NOT inline its body and SHALL instead emit its name, scope, brief description, and read-only absolute file path with an instruction not to modify rule files

---

### Requirement: Lightweight rule exclusion and non-interactive hint
The system SHALL allow excluding rules unsuitable for non-interactive `codex-cli` execution without altering rule body syntax.

#### Scenario: Exclude rule marked with codex false in frontmatter
- **WHEN** a rule file contains `codex: false` in its YAML frontmatter
- **THEN** `rule-resolver` SHALL skip it during automatic scanning and record it in `excludedRules`

#### Scenario: Exclude rule listed in plugin config excludedRules
- **WHEN** a rule name matches an entry in `config.excludedRules` (case-insensitive)
- **THEN** `rule-resolver` SHALL skip it during automatic scanning and record it in `excludedRules`

#### Scenario: Non-interactive header hint in injected prompt block
- **WHEN** `rule-resolver` generates a non-empty prompt block
- **THEN** the block header SHALL instruct Codex to strictly follow engineering and coding constraints while ignoring UI-only conversational conventions in non-interactive mode

---

### Requirement: Lifecycle control across exec, review, and resume
The system SHALL control rule injection behavior cleanly across `codex_exec`, `codex_review`, and `codex_resume`.

#### Scenario: Default auto-injection on exec and review
- **WHEN** `codex_exec` (either `workspace-write` or `read-only`) or `codex_review` is called without `inject_rules`
- **THEN** the server SHALL apply `config.autoInjectRules` (default `true`)

#### Scenario: No repeated auto-injection on resume, with optional explicit append
- **WHEN** `codex_resume` is called without `rules`
- **THEN** the server SHALL NOT auto-inject `always_on` rules again
- **WHEN** `codex_resume` is called with a non-empty `rules` array
- **THEN** the server SHALL resolve and prepend only those explicitly requested rules to the resume prompt

---

### Requirement: Observability in job records and Codex Console UI
The system SHALL record propagated rule metadata on each job and expose lightweight controls and status in the Codex Console UI.

#### Scenario: Job snapshot and text summary report propagated rules
- **WHEN** a Codex task starts or finishes with rule propagation active
- **THEN** the job snapshot and `formatJobTextSummary` SHALL display the resolved rule names (distinguishing inlined rules, path-referenced rules, and missing rules if any)

#### Scenario: Settings and monitor views in Codex Console UI
- **WHEN** the user opens the Codex Console UI
- **THEN** the Settings tab SHALL provide an `autoInjectRules` toggle and an `excludedRules` input persisted via `app_save_config`, and the Monitor job detail view SHALL render rule badges for the selected job
