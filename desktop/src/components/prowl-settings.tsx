import { FolderOpenIcon as FolderOpen, ArrowsClockwiseIcon as RotateCw } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { EngineCall } from "../engine-api";
import type { ProwlGroup, ProwlIndexDetails, ProwlOperation, ProwlProject, ProwlReply, ProwlSnapshot } from "../prowl-api";
import { ChoiceSelect } from "../ui/choice-select";
import { Button } from "../ui/button";
import { SettingsGroup } from "../ui/settings-group";
import { Switch } from "../ui/switch";
import "./prowl.css";

const groups: ProwlGroup[] = ["Code", "Git & review", "Docs & knowledge", "Memory & artifacts", "Models & setup"];
const count = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
type Values = Record<string, string | boolean>;

function privacyValues(policy?: ProwlProject["policy"]): Values {
  return { "memory-enabled": policy?.memory ?? true, sensitive: policy?.sensitive ?? false,
    "share-reusable": policy?.shared ?? false, excluded: policy?.excluded ?? false };
}

function outputValue(value: unknown, level = 0): React.ReactNode {
  if (value === null || value === undefined) return <span>—</span>;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value !== "object") return <span className="prowl-output-value">{String(value)}</span>;
  const entries = Object.entries(value);
  if (!entries.length) return <span>None</span>;
  if (level >= 4) return <pre>{JSON.stringify(value, null, 2)}</pre>;
  return <dl className="prowl-result-list">{entries.slice(0, 120).map(([key, item]) => <div key={key}>
    <dt>{Array.isArray(value) ? Number(key) + 1 : key.replaceAll("_", " ")}</dt>
    <dd>{item && typeof item === "object" && level > 0 ? <details><summary>{Array.isArray(item) ? `${item.length} items` : "Show details"}</summary>{outputValue(item, level + 1)}</details>
      : outputValue(item, level + 1)}</dd></div>)}</dl>;
}

function Result({ result }: { result: NonNullable<ProwlReply["prowlResult"]> }) {
  let content: React.ReactNode;
  try { content = outputValue(JSON.parse(result.output)); }
  catch { content = result.output ? <pre>{result.output}</pre> : <p>Operation completed.</p>; }
  return <section className="prowl-operation-result" aria-label="Prowl result">
    {result.directory && <Button variant="outline" size="compact" onClick={() => void window.ryoni?.revealWorkspace(result.directory!)}><FolderOpen /> Open export folder</Button>}
    <div>{content}</div>
    {result.truncated && <small>Output shortened. Narrow the request to inspect more detail.</small>}
  </section>;
}

export function ProwlSettings({ call, project, enabled, change }: {
  call: EngineCall; project?: string; enabled: boolean; change: (enabled: boolean) => void;
}) {
  const [snapshot, setSnapshot] = useState<ProwlSnapshot>();
  const [catalog, setCatalog] = useState<ProwlReply["prowlCatalog"]>();
  const [chosen, setChosen] = useState(project ?? "");
  const [group, setGroup] = useState<ProwlGroup>("Code");
  const [action, setAction] = useState("context");
  const [values, setValues] = useState<Values>({});
  const [confirm, setConfirm] = useState(false);
  const [job, setJob] = useState<string>();
  const starting = useRef(false);
  const [result, setResult] = useState<ProwlReply["prowlResult"]>();
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [overviewFailed, setOverviewFailed] = useState(false);
  const [detail, setDetail] = useState<{ path: string; index?: ProwlIndexDetails }>();
  const current = snapshot?.projects.find(row => row.path === chosen);
  const index = detail?.path === current?.path ? detail?.index : undefined;
  const operations = catalog?.operations.filter(row => row.group === group) ?? [];
  const operation = operations.find(row => row.id === action) ?? operations[0];

  const refresh = useCallback(async (force = false) => {
    setRefreshing(true);
    const answer = await call({ op: "prowl-overview", refresh: force });
    setOverviewFailed(!answer?.prowlOverview);
    if (answer?.prowlOverview) {
      setSnapshot(answer.prowlOverview);
      setChosen(prior => prior || answer.prowlOverview?.projects.find(row => row.available)?.path || "");
    }
    setRefreshing(false);
  }, [call]);

  useEffect(() => {
    void refresh();
    let active = true;
    void call({ op: "prowl-catalog" }).then(reply => { if (active) setCatalog(reply?.prowlCatalog); });
    return () => { active = false; };
  }, [call, refresh]);

  useEffect(() => {
    // A project with a lastIndex or recorded queries has an index even when the
    // indexed flag is stale; only skip when there is no signal at all.
    if (!current?.indexed && !current?.lastIndex && !current?.queries) return;
    let live = true;
    void call({ op: "prowl-index-details", project: current.path }).then(reply => {
      if (live) setDetail({ path: current.path, index: reply?.prowlIndexDetails });
    });
    return () => { live = false; };
  }, [call, current]);

  useEffect(() => {
    if (!job) return;
    let live = true, checking = false;
    const timer = window.setInterval(async () => {
      if (checking) return;
      checking = true;
      const answer = await call({ op: "prowl-job", id: job });
      checking = false;
      if (!live || answer?.prowlJob?.pending) return;
      setJob(undefined);
      if (answer?.prowlResult) {
        setResult(answer.prowlResult);
        if (["attach", "index", "restart", "brain-policy-set", "brain-relocate", "setup-configure"].includes(action)) void refresh(true);
      } else setError(answer?.prowlJob?.error ?? "Could not read the Prowl operation.");
    }, 400);
    return () => { live = false; window.clearInterval(timer); };
  }, [action, call, job, refresh]);

  function choose(item: ProwlOperation) {
    setAction(item.id);
    setValues(item.id === "brain-policy-set" ? privacyValues(current?.policy) : {});
    setConfirm(false);
    setResult(undefined);
    setError("");
  }

  async function run(event?: FormEvent, confirmed = false, selection = operation, data = values, cwd = chosen) {
    event?.preventDefault();
    if (!selection || job || starting.current) return;
    if (selection.confirm && !confirmed) { setConfirm(true); return; }
    setConfirm(false);
    setError("");
    setResult(undefined);
    starting.current = true;
    try {
      const reply = await call({ op: "prowl-run", action: selection.id, values: data, project: cwd, confirmed });
      if (reply?.prowlJob) setJob(reply.prowlJob.id);
      else setError("Could not start this Prowl operation.");
    } finally { starting.current = false; }
  }

  async function chooseFolder(key: string) {
    const path = await window.ryoni?.selectOmpDirectory();
    if (path) setValues(values => ({ ...values, [key]: path }));
  }

  async function attachFolder() {
    const path = await window.ryoni?.selectOmpDirectory();
    const attach = catalog?.operations.find(item => item.id === "attach");
    if (!path || !attach) return;
    setGroup(attach.group);
    choose(attach);
    setChosen(path);
    setValues({ query: path });
    await run(undefined, false, attach, { query: path }, path);
  }

  const available = !!snapshot?.version;
  return <div className="prowl-settings">
    <SettingsGroup>
      <div className="settings-row field"><span>Use code search in chats<small>Let agents find relevant code and cite its location.</small></span>
        <Switch aria-label="Use code search in chats" checked={enabled} onCheckedChange={change} />
      </div>
      <div className="settings-row field"><span>Code search on this device<small>{available ? `Prowl ${snapshot.version}` : refreshing ? "Checking Prowl…" : overviewFailed ? "Could not read Prowl status" : "Prowl is unavailable on this device"}</small></span>
        <Button size="icon-sm" variant="ghost-muted" aria-label="Refresh Prowl projects" title="Refresh Prowl projects" disabled={refreshing} onClick={() => void refresh(true)}><RotateCw /></Button>
      </div>
      <TerminalProwl />
    </SettingsGroup>
    <section className="prowl-settings-panel" aria-labelledby="prowl-projects-heading">
      <header><h3 id="prowl-projects-heading">Projects</h3><Button size="compact" variant="ghost-muted" disabled={!available || !!job} onClick={() => void attachFolder()}><FolderOpen /> Attach folder</Button></header>
      <div className="prowl-project-controls">
        <label className="field"><span>Workspace</span><ChoiceSelect aria-label="Prowl project" value={chosen} disabled={!!job} onValueChange={selectedValue => {
          const path = selectedValue;
          setChosen(path);
          setValues(operation?.id === "brain-policy-set" ? privacyValues(snapshot?.projects.find(item => item.path === path)?.policy) : {});
          setResult(undefined);
          setConfirm(false);
        }}>
          {!chosen && <option value="">Choose a project</option>}
          {chosen && !current && <option value={chosen}>{chosen}</option>}
          {snapshot?.projects.map(item => <option key={item.path} value={item.path} disabled={!item.available}>{item.name} · {item.path}</option>)}
        </ChoiceSelect></label>
        {current && <>
          <dl className="prowl-project-stats">
            <div><dt>Tokens saved</dt><dd>{count.format(current.savedTokens)}</dd></div>
            <div><dt>Files</dt><dd>{index ? count.format(index.files) : "—"}</dd></div>
            <div><dt>Symbols</dt><dd>{index ? count.format(index.symbols) : "—"}</dd></div>
            <div><dt>Relations</dt><dd>{index ? count.format(index.edges) : "—"}</dd></div>
            <div><dt>Resources</dt><dd>{index ? count.format(index.resources) : "—"}</dd></div>
          </dl>
          {!!index?.chunks ? <label className="prowl-index-progress"><span>Search coverage</span>
            <progress max={index.chunks} value={index.embedded} /><small>{count.format(index.embedded)} / {count.format(index.chunks)}</small></label>
            : <small>{current.countersUnavailable ? "Index counters unavailable" : !current.indexed && !current.lastIndex && !current.queries ? "Index pending" : index ? "Text search is ready"
              : detail?.path === current.path ? "Index details unavailable" : "Reading index details…"}</small>}
          {current.lastIndex && <small>Last indexed {new Date(current.lastIndex).toLocaleString()}</small>}
        </>}
      </div>
    </section>
    <section className="prowl-settings-panel" aria-labelledby="prowl-toolkit-heading">
      <header><h3 id="prowl-toolkit-heading">Run a Prowl command</h3></header>
      <div className="prowl-toolkit-tabs" role="group" aria-label="Prowl toolkit category">
        {groups.map(item => <button key={item} type="button" disabled={!!job} aria-pressed={group === item} onClick={() => {
          setGroup(item);
          const first = catalog?.operations.find(row => row.group === item);
          if (first) choose(first);
        }}>{item}</button>)}
      </div>
      {operation && <form className="prowl-toolkit-form" onSubmit={event => void run(event)}>
        <label className="field"><span>Operation</span>
          <ChoiceSelect aria-label="Prowl operation" disabled={!!job} value={operation.id} onValueChange={selectedValue => {
            const item = operations.find(row => row.id === selectedValue);
            if (item) choose(item);
          }}>{operations.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</ChoiceSelect>
        </label>
        {operation.fields.map(field => <label className={field.kind === "check" ? "prowl-check" : "field"} key={`${operation.id}:${field.key}`}>
          {field.kind === "check" ? <><input type="checkbox" disabled={!!job} checked={values[field.key] === true}
            onChange={event => setValues(current => ({ ...current, [field.key]: event.target.checked }))} /> {field.label}</>
            : <><span>{field.label}</span>{field.choices ? <ChoiceSelect aria-label={field.label} disabled={!!job} required={!field.optional}
              value={String(values[field.key] ?? "")} onValueChange={selectedValue => setValues(current => ({ ...current, [field.key]: selectedValue }))}>
                <option value="">Keep current</option>{field.choices.map(choice => <option value={choice.value} key={choice.value}>{choice.label}</option>)}
              </ChoiceSelect> : field.kind === "body" ? <textarea rows={4} disabled={!!job} required={!field.optional}
              value={String(values[field.key] ?? "")} onChange={event => setValues(current => ({ ...current, [field.key]: event.target.value }))} />
              : <div className="prowl-field-input"><input disabled={!!job} required={!field.optional} value={String(values[field.key] ?? "")}
                  onChange={event => setValues(current => ({ ...current, [field.key]: event.target.value }))} />
                {(field.kind === "folder" || (operation.id === "docs-add" && field.key === "query" && values.local === true)) &&
                  <Button variant="outline" size="compact" type="button" disabled={!!job} onClick={() => void chooseFolder(field.key)}><FolderOpen /> Browse</Button>}
              </div>}</>}
        </label>)}
        {confirm ? <div className="prowl-toolkit-confirm"><span>{operation.confirm}</span>
          <Button size="compact" variant="ghost-muted" type="button" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button size="compact" type="button" onClick={() => void run(undefined, true)}>Confirm</Button>
        </div> : <div className="prowl-toolkit-actions">
          <Button size="compact" type="submit" disabled={!available || !!job || (operation.project && !chosen)}>Run</Button>
          {!!job && <><small role="status">Prowl is working…</small><Button size="compact" variant="ghost-muted" type="button"
            onClick={() => void call({ op: "prowl-job", id: job, cancel: true })}>Cancel</Button></>}
        </div>}
      </form>}
      {error && <p className="prowl-operation-error" role="alert">{error}</p>}
      {result && <Result result={result} />}
    </section>
    {!!catalog?.commands && <details className="prowl-native-command-list"><summary>Native command reference</summary><pre>{catalog.commands}</pre></details>}
  </div>;
}

// Ryoni carries Prowl for its own agents; the terminal and other agents need the Ryoku app
function TerminalProwl() {
  const [state, setState] = useState<{ installed: boolean; ryokuHost: boolean } | "installing" | "failed">();
  useEffect(() => { void window.ryoni?.terminalProwl("status").then(setState, () => undefined); }, []);
  if (!state || (typeof state === "object" && !state.installed && !state.ryokuHost)) return null;
  const installed = typeof state === "object" && state.installed;
  return <div className="settings-row field"><span>In your terminal<small>{installed ? "The prowl command works in any terminal and for other coding agents."
    : state === "failed" ? "Prowl did not install. Try again." : "Install the prowl command for the terminal, Claude Code, Codex and other agents."}</small></span>
    {!installed && <Button size="sm" variant="outline" disabled={state === "installing"} onClick={() => {
      setState("installing");
      void window.ryoni?.terminalProwl("install").then(setState, () => setState("failed"));
    }}>{state === "installing" ? "Installing…" : "Install"}</Button>}
  </div>;
}
