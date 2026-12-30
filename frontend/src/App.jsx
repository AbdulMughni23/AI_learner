import MarkdownIt from "markdown-it";
import katex from "katex";
import "katex/dist/katex.min.css";
import { useEffect, useState, useRef } from "react";
import {
  BookOpen,
  MagnifyingGlass,
  Books,
  Plus,
  SignOut,
  UsersThree,
  PaperPlaneRight,
  FileText,
  Trash,
  UploadSimple,
  SlidersHorizontal,
  ChatsCircle,
  Stack,
  ArrowRight,
  List,
  X,
} from "@phosphor-icons/react";
import { api } from "./models/workspace";
import PasswordInput from "./components/lib/PasswordInput";
import { ChatSidebarProvider } from "./components/WorkspaceChat/ChatContainer/ChatSidebar";
import SourcesSidebar from "./components/WorkspaceChat/ChatContainer/SourcesSidebar";
import Citations from "./components/WorkspaceChat/ChatContainer/ChatHistory/Citation";
const providers = {
  search: "Document search",
  ollama: "Ollama",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};

// [start %, end %, expected seconds] for each ingestion step
const STAGES = {
  waiting: [0, 1, 10],
  parse: [0, 35, 90],
  structure: [35, 55, 60],
  formulas: [55, 75, 60],
  chunks: [75, 85, 5],
  embed: [85, 100, 15],
};
const STAGE_TEXT = {
  waiting: "Starting…",
  parse: "Reading the PDF",
  structure: "Building the chapter tree",
  formulas: "Converting formulas",
  chunks: "Making chunks and figures",
  embed: "Preparing search",
};
// Text with $...$, $$...$$, \(...\) or \[...\] maths rendered by KaTeX; everything else stays plain text
function MathText({ text }) {
  const parts = [];
  const re = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g;
  let last = 0, m, k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(<span key={k++}>{text.slice(last, m.index)}</span>);
    const display = m[1] !== undefined || m[2] !== undefined;
    const tex = (m[1] ?? m[2] ?? m[3] ?? m[4]).replace(/\$/g, " ");  // stray $ inside maths breaks KaTeX
    parts.push(
      <span key={k++} dangerouslySetInnerHTML={{
        __html: katex.renderToString(tex, { displayMode: display, throwOnError: false }),
      }} />,
    );
    last = re.lastIndex;
  }
  if (last < text.length) parts.push(<span key={k++}>{text.slice(last)}</span>);
  return <>{parts}</>;
}

const md = new MarkdownIt({ html: false, breaks: true });  // html:false = raw HTML is shown as text, never run
const MATH = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g;
// Markdown (bold, lists, headings) + KaTeX maths, for chat answers and worked solutions
function RichText({ text }) {
  const maths = [];
  const kept = text.replace(MATH, (all, a, b, c, d) => {  // 1) set the maths aside
    const tex = (a ?? b ?? c ?? d).replace(/\$/g, " ");
    maths.push(katex.renderToString(tex, { displayMode: a !== undefined || b !== undefined, throwOnError: false }));
    return `@@MATH${maths.length - 1}@@`;
  });
  const html = md.render(kept).replace(/@@MATH(\d+)@@/g, (_, i) => maths[Number(i)]);  // 2) Markdown, 3) maths back
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}

const BOX_TYPES = ["objectives", "learning_tip", "questions", "key_definitions", "investigation",
  "investigation_title", "worked_example", "activity", "command_word", "term", "other_box"];
const roleOf = (d) => (d.level ? "L" + d.level : "box:" + d.box);

function ReviewTree({ part, run, done }) {
  const [heads, setHeads] = useState(null);
  const [edits, setEdits] = useState({});
  const [open, setOpen] = useState(() => new Set());
  const toggle = (id) => setOpen((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  useEffect(() => {
    api("library/parts/" + part.id + "/headings").then((d) => {
      setHeads(d.headings);
      setEdits(d.edits || {});
    });
  }, [part.id]);
  if (!heads) return <p>Loading…</p>;
  if (!heads.length) return <p>Click <b>Rebuild</b> on this part once, then open Review again.</p>;

  const change = (id, patch) =>
    setEdits((all) => {
      const e = { ...(all[id] || {}), ...patch };
      Object.keys(e).forEach((k) => e[k] === undefined && delete e[k]);
      const next = { ...all, [id]: e };
      if (!Object.keys(e).length) delete next[id];
      return next;
    });

  return (
    <>
      <p>
        <b>{part.title}</b>: change a heading's role or name, then <b>Save &amp; rebuild</b>. The AI's choice is shown in grey.
      </p>
      {heads.map((h) => {
        const e = edits[h.id] || {};
        const role = e.level ? "L" + e.level : e.box ? "box:" + e.box : roleOf(h.ai);
        const level = role.startsWith("L") ? Number(role.slice(1)) : 5;
        return (
          <div key={h.id}>
            {h.ai.missing_section && (
              <div className="line" style={{ marginLeft: 2 * 16, gap: 6 }}>
                <small>New section (AI suggested):</small>
                <input
                  className="grow"
                  value={e.section_title ?? h.ai.missing_section}
                  onChange={(ev) =>
                    change(h.id, { section_title: ev.target.value === h.ai.missing_section ? undefined : ev.target.value })
                  }
                />
              </div>
            )}
            <div className="line" style={{ marginLeft: (Math.min(level, 5) - 1) * 16, gap: 6 }}>
              <button
                aria-label="Show what is under this heading"
                style={{ width: 22, flex: "none", padding: 0 }}
                onClick={() => toggle(h.id)}
              >
                {open.has(h.id) ? "▾" : "▸"}
              </button>
              <small style={{ width: 34 }}>p{h.page}</small>
              <select
                value={role}
                onChange={(ev) => {
                  const v = ev.target.value;
                  if (v === roleOf(h.ai)) change(h.id, { level: undefined, box: undefined });
                  else if (v.startsWith("L")) change(h.id, { level: Number(v.slice(1)), box: undefined });
                  else change(h.id, { box: v.slice(4), level: undefined });
                }}
              >
                {[1, 2, 3, 4].map((l) => (
                  <option key={l} value={"L" + l}>Level {l}</option>
                ))}
                {BOX_TYPES.map((b) => (
                  <option key={b} value={"box:" + b}>Box: {b.replace(/_/g, " ")}</option>
                ))}
              </select>
              <input
                className="grow"
                value={e.title ?? h.text}
                onChange={(ev) => change(h.id, { title: ev.target.value === h.text ? undefined : ev.target.value })}
              />
              <small style={{ color: "#888" }}>AI: {roleOf(h.ai).replace("box:", "")}</small>
            </div>
            {open.has(h.id) && (
              <div style={{ marginLeft: (Math.min(level, 5) - 1) * 16 + 28, whiteSpace: "pre-wrap", fontSize: 12,
                            border: "1px solid #333", borderRadius: 8, padding: 8, margin: "4px 0 8px", color: "#ccc" }}>
                {h.preview || "(nothing directly under this heading)"}
                <div style={{ color: "#888", marginTop: 4 }}>{h.size} items below</div>
              </div>
            )}
          </div>
        );
      })}
      <button
        className="primary"
        onClick={() =>
          run(async () => {
            await api("library/parts/" + part.id + "/edits", { edits });
            await api("library/parts/" + part.id + "/rebuild", {});
            await done();
          })
        }
      >
        Save &amp; rebuild
      </button>
    </>
  );
}

const formulaOk = (tex) => {
  try { katex.renderToString(tex, { throwOnError: true }); return true; } catch { return false; }
};

function ReviewFormulas({ part, run, done }) {
  const [data, setData] = useState(null);
  const [edits, setEdits] = useState({});
  const [onlyBad, setOnlyBad] = useState(false);
  const [removed, setRemoved] = useState(new Set());
  useEffect(() => {
    api("library/parts/" + part.id + "/review").then((d) => {
      setData(d);
      setEdits(d.formulaEdits || {});
      setRemoved(new Set(d.formulaRemoved || []));
    });
  }, [part.id]);
  if (!data) return <p>Loading…</p>;
  if (!data.formulas.length) return <p>No formulas yet. Click <b>Rebuild</b> on this part once, then open Review again.</p>;
  const rows = data.formulas.map((f) => {
    const original = data.latex[f.ref] ?? f.hint ?? "";
    const tex = edits[f.ref] ?? original;
    return { ...f, original, tex, ok: formulaOk(tex) };
  });
  const bad = rows.filter((r) => !r.ok && !removed.has(r.ref)).length;
  return (
    <>
      <div className="line" style={{ gap: 10 }}>
        <span className="grow">{rows.length} formulas · <b style={{ color: bad ? "#e66" : "#4caf8a" }}>{bad} invalid</b></span>
        <label><input type="checkbox" checked={onlyBad} onChange={(e) => setOnlyBad(e.target.checked)} /> Show only problems</label>
      </div>
      {rows.filter((r) => !onlyBad || (!r.ok && !removed.has(r.ref))).map((r) => (
        <div key={r.ref} style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10, alignItems: "center",
                                  borderTop: "1px solid #333", padding: "8px 0", opacity: removed.has(r.ref) ? 0.4 : 1, }}>
          <div>
            <small>p{r.page}</small>
            <img src={`/api/library/parts/${part.id}/file/formulas/${r.img}`} alt="formula"
                 style={{ maxWidth: "100%", background: "#fff", borderRadius: 4, display: "block" }} />
            <label style={{ display: "flex", gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={removed.has(r.ref)}
                onChange={(e) => setRemoved((s) => {
                  const n = new Set(s);
                  e.target.checked ? n.add(r.ref) : n.delete(r.ref);
                  return n;
                })}
              />
              Not a formula (remove)
            </label>
          </div>
          <textarea
            rows={3}
            style={{ border: "1px solid " + (r.ok ? "#999" : "#e66"), borderRadius: 8, padding: 6, background: "#fff", color: "#111", fontFamily: "monospace", fontSize: 12 }}
            value={r.tex}
            onChange={(e) => {
              const v = e.target.value;
              setEdits((all) => {
                const next = { ...all };
                if (v === r.original) delete next[r.ref]; else next[r.ref] = v;
                return next;
              });
            }}
          />
          <div>
            {r.ok
              ? <span dangerouslySetInnerHTML={{ __html: katex.renderToString(r.tex, { displayMode: true, throwOnError: false }) }} />
              : <b style={{ color: "#e66" }}>Invalid LaTeX</b>}
            {edits[r.ref] !== undefined && <small> · edited</small>}
          </div>
        </div>
      ))}
      <button className="primary" onClick={() => run(async () => {
        await api("library/parts/" + part.id + "/formula-edits", { edits, remove: [...removed] });
        await api("library/parts/" + part.id + "/rebuild", {});
        await done();
      })}>Save &amp; rebuild</button>
    </>
  );
}

function ReviewFigures({ part, run, done }) {
  const [data, setData] = useState(null);
  const [remove, setRemove] = useState(new Set());
  const [captions, setCaptions] = useState({});
  useEffect(() => {
    api("library/parts/" + part.id + "/review").then((d) => {
      setData(d);
      setRemove(new Set(d.figureEdits?.remove || []));
      setCaptions(d.figureEdits?.captions || {});
    });
  }, [part.id]);
  if (!data) return <p>Loading…</p>;
  if (!data.figures.length) return <p>No figures yet. Click <b>Rebuild</b> on this part once, then open Review again.</p>;
  return (
    <>
      <p>{data.figures.length} figures · {remove.size} removed. Tick <b>Remove</b> for decorative pictures (title images, icons).</p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 12 }}>
        {data.figures.map((f) => {
          const off = remove.has(f.ref);
          return (
            <div key={f.ref} style={{ border: "1px solid #444", borderRadius: 8, padding: 8, opacity: off ? 0.4 : 1 }}>
              <img src={`/api/library/parts/${part.id}/file/figures/${f.id}.png`} alt={f.id}
                   style={{ width: "100%", height: 140, objectFit: "contain", background: "#fff", borderRadius: 4 }} />
              <small>{f.id} · p{f.page}</small>
              <label style={{ display: "flex", gap: 6 }}>
                <input type="checkbox" checked={off} onChange={(e) => setRemove((s) => {
                  const n = new Set(s);
                  e.target.checked ? n.add(f.ref) : n.delete(f.ref);
                  return n;
                })} />
                Remove
              </label>
              <textarea
                rows={2}
                style={{ width: "100%", border: "1px solid #999", borderRadius: 6, padding: 4, background: "#fff", color: "#111", fontSize: 12 }}
                placeholder="Caption"
                value={captions[f.ref] ?? f.caption}
                onChange={(e) => setCaptions((c) => ({ ...c, [f.ref]: e.target.value }))}
              />
            </div>
          );
        })}
      </div>
      <button className="primary" onClick={() => run(async () => {
        await api("library/parts/" + part.id + "/figure-edits", { remove: [...remove], captions });
        await api("library/parts/" + part.id + "/rebuild", {});
        await done();
      })}>Save &amp; rebuild</button>
    </>
  );
}

function Review(props) {
  const [tab, setTab] = useState("headings");
  return (
    <>
      <div className="line" style={{ gap: 6, justifyContent: "flex-start", marginBottom: 10 }}>
        {["headings", "formulas", "figures"].map((t) => (
          <button key={t} className={tab === t ? "primary" : ""} onClick={() => setTab(t)}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      {tab === "headings" && <ReviewTree {...props} />}
      {tab === "formulas" && <ReviewFormulas {...props} />}
      {tab === "figures" && <ReviewFigures {...props} />}
    </>
  );
}


function ProcessingOverlay({ doc }) {
  const s = doc.ingest;
  const [shown, setShown] = useState(0);
  const since = useRef({ stage: null, t: 0 });
  useEffect(() => {
    if (since.current.stage !== s.stage) since.current = { stage: s.stage, t: Date.now() };
    const tick = () => {
      const [start, end, expected] = STAGES[s.stage] || [0, 99, 60];
      const elapsed = (Date.now() - since.current.t) / 1000;
      const creep = start + (end - 1 - start) * Math.min(1, elapsed / expected);
      // never go backwards; creep (or real progress) but stop 1 below the step's end
      setShown((prev) => Math.max(prev, start, Math.min(end - 1, Math.max(creep, s.percent || 0))));
    };
    tick();
    const t = setInterval(tick, 250);
    return () => clearInterval(t);
  }, [s.stage, s.percent]);
  return (
    <div className="processing" role="alert" aria-busy="true">
      <div className="icon">
        <BookOpen size={84} className="book" />
        <MagnifyingGlass size={44} weight="bold" className="glass" />
      </div>
      <strong>{Math.floor(shown)}%</strong>
      <div className="bar">
        <div style={{ width: shown + "%" }} />
      </div>
      <p>Processing {doc.name}</p>
      <small>
        {STAGE_TEXT[s.stage] || s.stage}
        {s.message ? " · " + s.message : ""}
      </small>
    </div>
  );
}

function Brand() {
  return (
    <div className="brand">
      <Books weight="duotone" size={29} /> Study
    </div>
  );
}
function credentials(setup) {
  return (
    <>
      <label>
        Username
        <input name="name" required autoComplete="username" maxLength={40} />
      </label>
      <label>
        Password
        <PasswordInput
          name="password"
          required
          minLength={10}
          placeholder="At least 10 characters"
          autoComplete={setup ? "new-password" : "current-password"}
        />
      </label>
    </>
  );
}
function roles(current = "student", onChange) {
  return (
    <select
      aria-label="Role"
      name="role"
      defaultValue={current}
      onChange={onChange}
    >
      <option value="student">Student</option>
      <option value="teacher">Teacher</option>
      <option value="admin">Admin</option>
    </select>
  );
}
export default function App() {
  const [session, setSession] = useState(),
    [spaces, setSpaces] = useState([]),
    [id, setId] = useState(),
    [detail, setDetail] = useState(),
    [users, setUsers] = useState([]),
    [panel, setPanel] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [mobile, setMobile] = useState(false),
    [reply, setReply] = useState(null),
    [question, setQuestion] = useState(""),
    [quiz, setQuiz] = useState([]),
    [count, setCount] = useState(5),
    [editing, setEditing] = useState(-1),
    [instruction, setInstruction] = useState(""),
    [quizId, setQuizId] = useState(0),
    [title, setTitle] = useState(""),
    [saved, setSaved] = useState([]),
    [view, setView] = useState("chat"),
    [taking, setTaking] = useState(null),
    [picks, setPicks] = useState([]),
    [result, setResult] = useState(null),
    [library, setLibrary] = useState(null),
    [outline, setOutline] = useState([]),
    [scope, setScope] = useState(null),
    [qPart, setQPart] = useState(null),
    [qDocs, setQDocs] = useState([]),
    [qLevel, setQLevel] = useState("standard"),
    [qExamples, setQExamples] = useState(""),
    [qContext, setQContext] = useState(""),
    [review, setReview] = useState(null),
    [contents, setContents] = useState(null);


  const end = useRef(),
    input = useRef();
  const user = session?.user,
    staff = user && user.role !== "student",
    admin = user?.role === "admin",
    w = spaces.find((s) => s.id === id),
    base = "w/" + id;
  async function run(fn) {
    setError("");
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
      setReply(null);
    }
  }
  async function refresh(next = id) {
    const list = await api("workspaces");
    const current = list.find((s) => s.id === next) || list[0];
    const state = current ? await api("w/" + current.id) : null;
    setSpaces(list);
    setId(current?.id);
    setDetail(state);
    if (current?.id !== id) {
      setQuestion("");
      setView("chat");
      setQuiz([]);
      setQuizId(0);
      setTaking(null);
    }
  }
  async function init() {
    const state = await api("session");
    setSession(state);
    if (state.user) {
      await refresh();
      if (state.user.role !== "student") setUsers(await api("users"));
    }
  }
  useEffect(() => {
    run(init);
  }, []);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [detail, reply]);
  
  function show(name) {
    setMobile(false);
    setError("");
    setPanel(name);
  }
  const update = (i, q) =>
    setQuiz((list) => list.map((x, k) => (k === i ? q : x)));
  
    const processing = detail?.docs?.find(
    (d) => d.ingest && !["done", "error", "none"].includes(d.ingest.stage),
  );
  useEffect(() => {
    if (!processing) return;
    const t = setInterval(() => refresh().catch(() => {}), 2000);
    return () => clearInterval(t);
  }, [!!processing, id]);

  const loadLibrary = async () => setLibrary(await api("library"));
  const libProcessing = library?.files
    .flatMap((f) => f.parts.map((p) => ({ ...p, fileName: f.name })))
    .find((p) => !["done", "error"].includes(p.status.stage));
  useEffect(() => {
    if (!libProcessing) return;
    const t = setInterval(() => loadLibrary().catch(() => {}), 2000);
    return () => clearInterval(t);
  }, [!!libProcessing]);
  useEffect(() => {
    setScope(null);
    setContents(null);
    setQPart(null);
    try { setQContext(localStorage.getItem("quizContext:" + id) || ""); } catch { setQContext(""); }
    setQDocs([]);
    if (!id) return setOutline([]);
    api("w/" + id + "/tree").then(setOutline).catch(() => setOutline([]));
  }, [id, detail?.parts?.length]);


  const saveQuiz = (approved) =>
  run(async () => {
    const d = await api(base + "/quizzes", { id: quizId, title, questions: quiz, approved });
    setQuizId(d.id);
    setSaved(await api(base + "/quizzes"));
  });

  const quizSource = () => ({ part: qPart?.part, path: qPart?.path, docs: qDocs, difficulty: qLevel, examples: qExamples, context: qContext });

  const saveContext = (v) => {
    setQContext(v);
    try { localStorage.setItem("quizContext:" + id, v); } catch {}
  };

  useEffect(() => {
    const escape = (e) => {
      if (e.key === "Escape" && !busy) {
        setPanel("");
        setMobile(false);
      }
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [busy]);
  const submit = (fn) => (e) => {
    e.preventDefault();
    if (busy) return;
    const values = Object.fromEntries(new FormData(e.currentTarget));
    run(() => fn(values));
  };
  const notice = error && (
    <p role="alert" className="notice">
      {error}
    </p>
  );
  if (!session)
    return <div className="center">{notice || "Opening Study…"}</div>;
  if (!user)
    return (
      <div className="center">
        <form
          className="card"
          onSubmit={submit(async (data) => {
            await api("login", { ...data, setup: session.setup });
            await init();
          })}
        >
          <Brand />
          <h1>{session.setup ? "Create an administrator" : "Welcome back"}</h1>
          <p>
            {session.setup
              ? "Set up the first account on this computer."
              : "Sign in to your workspaces."}
          </p>
          {credentials(session.setup)}
          {notice}
          <button className="primary" disabled={busy}>
            {session.setup ? "Create account" : "Sign in"}
            <ArrowRight />
          </button>
        </form>
      </div>
    );
  async function ask() {
    if (!question.trim() || busy) return;
    const q = question;
    setReply({ q, answer: "" });
    let answer = "";
    const sources = await api(
      base + "/chat",
      { q, provider: w.provider, scope },
      "POST",
      (text) => {
        answer += text;
        setReply({ q, answer });
      },
    );
    setDetail({
      ...detail,
      history: [...detail.history, { q, answer, sources }],
    });
    setQuestion("");
    setTimeout(() => input.current?.focus(), 50);
  }
  const newButton = staff && (
    <button
      className="btn"
      disabled={busy}
      onClick={() => show("New workspace")}
    >
      <Plus />
      New workspace
    </button>
  );
  return (
    <div className="layout">
      {mobile && <div className="scrim" onClick={() => setMobile(false)} />}
      <nav className={mobile ? "open" : ""}>
        <Brand />
        {newButton}
        <div className="eyebrow">Workspaces</div>
        <div className="grow overflow-auto">
          {spaces.map((s) => (
            <button
              key={s.id}
              className={"row " + (s.id === id ? "selected" : "")}
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await refresh(s.id);
                  show("");
                })
              }
            >
              <Stack />
              <span className="truncate">{s.name}</span>
            </button>
          ))}
        </div>
        {admin && (
          <button className="row" disabled={busy} onClick={() => show("Users")}>
            <UsersThree />
            Users & roles
          </button>
        )}
                {staff && (
          <button
            className="row"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await loadLibrary();
                show("Library");
              })
            }
          >
            <Books />
            Library
          </button>
        )}
        <footer>
          <b>{user.name[0].toUpperCase()}</b>
          <div className="grow truncate">
            {user.name}
            <small>{user.role}</small>
          </div>
          <button
            aria-label="Sign out"
            title="Sign out"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api("logout", {});
                location.reload();
              })
            }
          >
            <SignOut />
          </button>
        </footer>
      </nav>
      <main>
        {processing && <ProcessingOverlay doc={processing} />}
        {libProcessing && (
          <ProcessingOverlay
            doc={{ name: `${libProcessing.title} (${libProcessing.fileName}, pp ${libProcessing.first}–${libProcessing.last})`, ingest: libProcessing.status }}
          />
        )}
        
        <header>
          <button
            className="hamb"
            aria-label="Menu"
            onClick={() => setMobile(true)}
          >
            <List />
          </button>
          <strong className="grow truncate">{w?.name || "Workspaces"}</strong>
          {w && (
            <>
              <button
                disabled={busy}
                className="btn"
                
              onClick={() =>
                  run(async () => {
                    if (w.manage && staff) await loadLibrary();
                    show("Documents");
                  })
                }
              >
                <FileText />
                Files · {detail.docs.length + (detail.parts?.length || 0)}

              </button>
              <button
                 className={view === "chat" ? "btn primary" : "btn"}
                 disabled={busy}
                 onClick={() => setView("chat")}
               >
                 Chat
              </button>
              <button
                className={view === "quiz" ? "btn primary" : "btn"}
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    setSaved(await api(base + "/quizzes"));
                    setView("quiz");
                  })
                }
              >
                Quiz
              </button>
              {w.manage && (  
                <> 
                  <button
                    className="btn"
                    aria-label="Members"
                    disabled={busy}
                    onClick={() => show("Members")}
                  >
                    <UsersThree />
                  </button>
                  <button
                    className="btn"
                    aria-label="Settings"
                    disabled={busy}
                    onClick={() => show("Settings")}
                  >
                    <SlidersHorizontal />
                  </button>
                </>
              )}
            </>
          )}
        </header>
        {!panel && notice}
        {!w ? (
          <section className="welcome">
            <Stack />
            <h1>
              {staff ? "Create your first workspace" : "No workspaces yet"}
            </h1>
            <p>
              {staff
                ? "Group your reading and conversations by subject."
                : "Ask a teacher to add you to a workspace."}
            </p>
            {newButton}
          </section>
                ) : view === "quiz" ? (
          <section className="column" style={{ minHeight: 0 }}>
            <div className="scroll">
              <div style={{ maxWidth: 820, width: "100%", margin: "0 auto", padding: "32px 4%" }}>
                <h2>Quiz</h2>
                <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0 }}>
                {w.manage ? (
                  <>
                  {saved.length > 0 && (
                  <ul>
                    {saved.map((s) => (
                      <li key={s.id}>
                        <strong>{s.title}</strong> · {s.approved ? "Approved" : "Draft"} · {s.questions.length} questions{" "}
                        <button
                          onClick={() => {
                            setQuiz(s.questions);
                            setQuizId(s.id);
                            setTitle(s.title);
                            setEditing(-1);
                          }}
                        >
                          Open
                        </button>{" "}
                        <button
                          onClick={() =>
                            confirm("Delete this quiz?") &&
                            run(async () => {
                              await api(base + "/quizzes/" + s.id, undefined, "DELETE");
                              if (quizId === s.id) { setQuizId(0); setQuiz([]); }
                              setSaved(await api(base + "/quizzes"));
                            })
                          }
                        >
                          Delete
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                  <div className="line">
                    <input
                      type="number"
                      min="1"
                      max="10"
                      value={count}
                      aria-label="Number of questions"
                      onChange={(e) => setCount(Number(e.target.value))}
                    />
                    <button
                      className="primary"
                      onClick={() =>
                        run(async () => {
                          const d = await api(base + "/quiz", { count, source: quizSource() });
                          setQuiz(d.questions);
                          setEditing(-1);
                          setQuizId(0);
                          setTitle("");
                        })
                      }
                    >
                      {busy ? "Writing questions…" : "Generate"}
                    </button>
                    {quiz.length > 0 && (
                      <button
                        onClick={() =>
                          run(async () => {
                            const d = await api(base + "/quiz", { count, avoid: quiz.map((x) => x.question), source: quizSource() });
                            setQuiz([...quiz, ...d.questions]);
                          })
                        }
                      >
                        Add {count} more
                      </button>
                    )}
                  </div>
                  <ol>
                    {quiz.map((q, i) => (
                      <li key={i}>
                        {editing === i ? (
                          <div>
                            <textarea
                              value={q.question}
                              aria-label="Question"
                              onChange={(e) => update(i, { ...q, question: e.target.value })}
                            />
                            {q.options.map((o, j) => (
                              <div className="line" key={j}>
                                <input
                                  type="radio"
                                  name={"answer" + i}
                                  aria-label="Correct answer"
                                  checked={o === q.answer}
                                  onChange={() => update(i, { ...q, answer: o })}
                                />
                                <input
                                  value={o}
                                  aria-label={"Option " + (j + 1)}
                                  onChange={(e) =>
                                    update(i, {
                                      ...q,
                                      options: q.options.map((x, k) => (k === j ? e.target.value : x)),
                                      answer: o === q.answer ? e.target.value : q.answer,
                                    })
                                  }
                                />
                              </div>
                            ))}
                            <div className="line">
                              <input
                                placeholder="Or tell the AI what to change, e.g. use simpler numbers"
                                value={instruction}
                                onChange={(e) => setInstruction(e.target.value)}
                              />
                              <button
                                disabled={!instruction.trim()}
                                onClick={() =>
                                  run(async () => {
                                    const d = await api(base + "/quiz/edit", { question: q, instruction });
                                    update(i, d.questions[0]);
                                    setInstruction("");
                                  })
                                }
                              >
                                Apply
                              </button>
                            </div>
                            <button className="primary" onClick={() => setEditing(-1)}>
                              Done
                            </button>
                          </div>
                        ) : (
                          <>
                            <strong>{q.question}</strong>
                            <ul>
                              {q.options.map((o, j) => (
                                <li key={j}>
                                  {o === q.answer ? "✔ " : ""}
                                  {o}
                                </li>
                              ))}
                            </ul>
                            {q.solution && (
                              <details>
                                <summary>
                                  Worked solution (teachers only)
                                </summary>
                                <div style={{ fontSize: 13 }}><RichText text={q.solution} /></div>
                              </details>
                            )}
                            <small>{q.source}</small>{" "}
                            <button onClick={() => { setInstruction(""); setEditing(i); }}>Edit</button>{" "}
                            <button
                              onClick={() =>
                                run(async () => {
                                  const d = await api(base + "/quiz", {
                                    count: 1,
                                    avoid: quiz.map((x) => x.question),
                                    source: quizSource()
                                  });
                                  update(i, d.questions[0]);
                                })
                              }
                            >
                              Retry
                            </button>
                          </>
                        )}
                      </li>
                    ))}
                  </ol>
                  <fieldset style={{ border: "1px solid #444", borderRadius: 8, padding: 10, margin: "10px 0" }}>
                    <legend>Questions from</legend>
                    {outline.length > 0 && (
                      <label>
                        Textbook section{" "}
                        <select
                          value={qPart ? qPart.part + "|" + qPart.path : ""}
                          onChange={(e) => {
                            const v = e.target.value;
                            if (!v) return setQPart(null);
                            const i = v.indexOf("|");
                            setQPart({ part: Number(v.slice(0, i)), path: v.slice(i + 1) });
                          }}
                        >
                          <option value="">— none —</option>
                          {outline.map((o) => (
                            <optgroup key={o.part} label={o.title}>
                              <option value={o.part + "|"}>Whole part</option>
                              {o.nodes
                                .filter((n) => n.level >= 2 && n.level <= 4)
                                .map((n, i) => (
                                  <option key={i} value={o.part + "|" + n.path}>
                                    {"\u00A0\u00A0\u00A0".repeat(n.level - 2) + n.title}
                                  </option>
                                ))}
                            </optgroup>
                          ))}
                        </select>
                      </label>
                    )}
                    {detail.docs.length > 0 && (
                      <div>
                        <small>Workspace uploads: </small>
                        {detail.docs.map((d) => (
                          <label key={d.id} style={{ display: "inline-flex", gap: 4, marginRight: 10 }}>
                            <input
                              type="checkbox"
                              checked={qDocs.includes(d.id)}
                              onChange={(e) =>
                                setQDocs(e.target.checked ? [...qDocs, d.id] : qDocs.filter((x) => x !== d.id))
                              }
                            />
                            {d.name}
                          </label>
                        ))}
                      </div>
                    )}
                    {!qPart && !qDocs.length && (
                      <small>Nothing chosen: questions come from random workspace uploads.</small>
                    )}
                    <label>
                      Course context (subject, level, exam board, style)
                      <textarea
                        rows={3}
                        style={{ border: "1px solid #999", borderRadius: 8, padding: 8, background: "#fff", color: "#111" }}
                        placeholder="e.g. UK A-level Physics, Year 12. Include numerical questions with SI units."
                        value={qContext}
                        onChange={(e) => saveContext(e.target.value)}
                      />
                    </label>
                    <button
                      type="button"
                      disabled={!qContext.trim()}
                      onClick={() =>
                        run(async () => {
                          const d = await api(base + "/quiz/improve", { text: qContext });
                          saveContext(d.text);
                        })
                      }
                    >
                      Improve with AI
                    </button>
                      <label>
                        Difficulty{" "}
                        <select value={qLevel} onChange={(e) => setQLevel(e.target.value)}>
                          <option value="recall">Recall: facts and definitions</option>
                          <option value="standard">Standard: apply one idea, simple calculations</option>
                          <option value="exam">Exam: multi-step, graphs, unfamiliar contexts</option>
                        </select>
                      </label>
                      <label>
                        Your example questions (optional)
                        <textarea
                          rows={3}
                          style={{ border: "1px solid #999", borderRadius: 8, padding: 8, background: "#fff", color: "#111" }}
                          placeholder="Paste questions you like, separated by a blank line"
                          value={qExamples}
                          onChange={(e) => setQExamples(e.target.value)}
                        />
                      </label>
                  </fieldset>
                  {quiz.length > 0 && (
                    <div className="line">
                      <input
                        placeholder="Quiz title"
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                      />
                      <button onClick={() => saveQuiz(false)}>Save draft</button>
                      <button className="primary" onClick={() => saveQuiz(true)}>
                        Approve
                      </button>
                    </div>
                  )}
                  </>
                  ) : !taking ? (
                    saved.length ? (
                      <ul>
                        {saved.map((s) => (
                          <li key={s.id}>
                            <strong>{s.title}</strong> · {s.questions.length} questions{" "}
                            <button
                              onClick={() => {
                                setTaking(s);
                                setPicks([]);
                                setResult(null);
                              }}
                            >
                              Start
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p>No quizzes yet.</p>
                    )
                  ) : (
                    <>
                      <h3>{taking.title}</h3>
                      {result && (
                        <p>
                          <strong>Score: {result.score} / {result.total}</strong>
                        </p>
                      )}
                      <ol>
                        {taking.questions.map((q, i) => (
                          <li key={i}>
                            <strong><MathText text={q.question} /></strong>
                            {q.options.map((o, j) => (
                              <label key={j} className="line" style={{ justifyContent: "flex-start", gap: 8 }}>
                                <input
                                  type="radio"
                                  name={"pick" + i}
                                  disabled={!!result}
                                  checked={picks[i] === o}
                                  onChange={() =>
                                    setPicks((p) => {
                                      const n = [...p];
                                      n[i] = o;
                                      return n;
                                    })
                                  }
                                />
                                <MathText text={o} />
                                {result && o === result.results[i].answer ? " ✔" : ""}
                              </label>
                            ))}
                            {result && (
                              <small>{result.results[i].correct ? "Correct" : "Not quite: the correct answer is ticked"}</small>
                            )}
                          </li>
                        ))}
                      </ol>
                      {!result && (
                        <button
                          className="primary"
                          disabled={taking.questions.some((_, i) => !picks[i])}
                          onClick={() =>
                            run(async () =>
                              setResult(await api(base + "/quizzes/" + taking.id + "/attempt", { answers: picks })),
                            )
                          }
                        >
                          Submit
                        </button>
                      )}{" "}
                      <button onClick={() => setTaking(null)}>Back to quizzes</button>
                    </>
                  )} 
                </fieldset>
              </div>
            </div>
          </section>
        ) : (
          <ChatSidebarProvider key={id + "-" + !!detail.history.length}>
            <div className="chat">
              {outline.length > 0 && (
                <aside className="outline">
                  <div className="eyebrow">Chapters</div>
                  <button
                    className={"row " + (!scope ? "selected" : "")}
                    onClick={() => { setScope(null); setContents(null); }}
                  >
                    Whole workspace
                  </button>
                  {outline.map((o) => (
                    <div key={o.part}>
                      <small>{o.title}</small>
                      {o.nodes
                        .filter((n) => n.level >= 2 && n.level <= 4)
                        .map((n, i) => (
                          <div key={i} style={{ display: "flex", alignItems: "center", paddingLeft: (n.level - 2) * 14 }}>
                            {staff ?(<button
                              aria-label={"Show the text under " + n.title}
                              title="Show the text under this heading"
                              style={{ width: 22, flex: "none", padding: 0 }}
                              onClick={() => {
                                if (contents?.path === n.path && contents?.part === o.part) return setContents(null);
                                api(`w/${id}/preview?part=${o.part}&path=${encodeURIComponent(n.path)}`)
                                  .then((d) => setContents({ title: n.title, path: n.path, ...d }))
                                  .catch(() => setContents(null));
                              }}
                            >
                              {contents?.path === n.path && contents?.part === o.part ? "▾" : "▸"}
                            </button>
                            ) : (
                              <span style={{ width: 22, flex: "none" }} />
                            )}

                            <button
                              className={"row " + (scope?.part === o.part && scope.path === n.path ? "selected" : "")}
                              onClick={() => setScope({ part: o.part, path: n.path, title: n.title })}
                            >
                              {n.title}
                            </button>
                          </div>
                        ))}
                    </div>
                  ))}
                </aside>
              )}
              <section className="column">
                <div className="scroll">
                  <div className="thread">
                    {!detail.history.length && !reply && (
                      <div className="welcome">
                        <ChatsCircle weight="duotone" />
                        <h1>
                          {detail.docs.length
                            ? "What would you like to explore?"
                            : "Start with your reading"}
                        </h1>
                        <p>
                          {detail.docs.length
                            ? "Ask about a topic, then open Sources to check the original passages."
                            : w.manage
                              ? "Upload a document to find and cite passages in this workspace."
                              : "Your teacher can add documents here."}
                        </p>
                        {w.manage && !detail.docs.length && (
                          <button
                            className="primary"
                            onClick={() => show("Documents")}
                          >
                            <UploadSimple />
                            Add documents
                          </button>
                        )}
                      </div>
                    )}
                                        {contents && (
                      <details open className="contents" style={{ border: "1px solid #444", borderRadius: 10, padding: 10, marginBottom: 16 }}>
                        <summary>
                          <b>Contents of {contents.title}</b> · {contents.items.length} chunks{" "}
                          <button onClick={(e) => { e.preventDefault(); setContents(null); }} aria-label="Close">×</button>
                        </summary>
                        {!contents.items.length && <p>No text under this heading.</p>}
                        {contents.items.map((it, i) => (
                          <details key={i} style={{ borderTop: "1px solid #333", padding: "6px 0" }}>
                            <summary>
                              {it.title}
                              {it.box ? ` [${it.box.replace(/_/g, " ")}]` : ""} · p. {it.page}
                            </summary>
                            <RichText text={it.text} />
                            {it.figures?.length > 0 && (
                              <div className="line" style={{ justifyContent: "flex-start", gap: 8, flexWrap: "wrap" }}>
                                {it.figures.map((f) => (
                                  <a key={f} href={`/api/w/${id}/figure/${contents.part}/${f}`} target="_blank" rel="noreferrer">
                                    <img src={`/api/w/${id}/figure/${contents.part}/${f}`} alt={f}
                                         style={{ height: 80, borderRadius: 6, border: "1px solid #444", background: "#fff" }} />
                                  </a>
                                ))}
                              </div>
                            )}
                          </details>
                        ))}
                      </details>
                    )}
                    {[...detail.history, ...(reply ? [reply] : [])].map(
                      ({ q, answer, sources }, i) => (
                        <article key={i}>
                          <div className="bubble">{q}</div>
                          <div className="by">
                            <Books weight="duotone" />
                            Study
                          </div>
                          <div className="answer">{answer ? <RichText text={answer} /> : "Thinking…"}</div>
                          {sources?.some((s) => s.figures?.length) && (
                            <div className="line" style={{ justifyContent: "flex-start", gap: 8, flexWrap: "wrap" }}>
                              {sources.flatMap((s) =>
                                (s.figures || []).map((f) => (
                                  <a key={s.part + f} href={`/api/w/${id}/figure/${s.part}/${f}`} target="_blank" rel="noreferrer" title={f}>
                                    <img
                                      src={`/api/w/${id}/figure/${s.part}/${f}`}
                                      alt={f}
                                      style={{ height: 90, borderRadius: 6, border: "1px solid #444", background: "#fff" }}
                                    />
                                  </a>
                                )),
                              )}
                            </div>
                          )}
                          {sources?.length > 0 && (
                            <div className="refs">
                              <Citations sources={sources} />
                              <span>
                                {sources
                                  .map(
                                    (s, i) =>
                                      "[" +
                                      (i + 1) +
                                      "] " +
                                      s.title +
                                      (s.page ? " · p. " + s.page : ""),
                                  )
                                  .join("   ")}
                              </span>
                            </div>
                          )}
                        </article>
                      ),
                    )}
                    <div ref={end} />
                  </div>
                </div>
                <div className="compose">
                  <div className="box">
                    <textarea
                      ref={input}
                      aria-label="Question"
                      rows={2}
                      maxLength={3000}
                      placeholder={
                        w.provider === "search"
                          ? "Search your documents…"
                          : "Ask a question…"
                      }
                      value={question}
                      disabled={busy}
                      onChange={(e) => setQuestion(e.target.value)}
                      onKeyDown={(e) => {
                        if (
                          e.key === "Enter" &&
                          !e.shiftKey &&
                          !e.nativeEvent.isComposing
                        ) {
                          e.preventDefault();
                          run(ask);
                        }
                      }}
                    />
                    <div className="line">
                      <button
                        disabled={!w.manage || busy}
                        onClick={() => show("Settings")}
                      >
                        {providers[w.provider]} {w.model}
                      </button>
                      <button
                        className="primary"
                        aria-label="Send"
                        disabled={busy || !question.trim()}
                        onClick={() => run(ask)}
                      >
                        <PaperPlaneRight weight="fill" />
                      </button>
                    </div>
                  </div>
                  <div className="line foot">
                    <span>
                      {w.provider === "search"
                        ? "Keyword matches · No AI model"
                        : w.provider !== "ollama"
                          ? "Cloud · Questions, excerpts and recent chat go to "+ providers[w.provider]
                          : "Local model · Verify the cited passages"}
                    </span>
                    <button
                      disabled={busy}
                      onClick={() =>
                        confirm("Clear your chat history?") &&
                        run(async () => {
                          await api(base + "/chat", undefined, "DELETE");
                          await refresh();
                        })
                      }
                    >
                      Clear chat
                    </button>
                  </div>
                </div>
              </section>
              <SourcesSidebar />
            </div>
          </ChatSidebarProvider>
        )}
      </main>
      {panel && (
        <div
          className="overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !busy) show("");
          }}
        >
          <section
            className={"card" + (["Review", "Library"].includes(panel) ? " wide" : "")}
            role="dialog"
            aria-label={panel}
          >
            <div className="line">
              <h2>{panel}</h2>
              <button
                disabled={busy}
                aria-label="Close"
                onClick={() => show("")}
              >
                <X />
              </button>
            </div>
            {notice}
            <fieldset disabled={busy}>
              {panel === "New workspace" && (
                <form
                  onSubmit={submit(async (data) => {
                    const s = await api("workspaces", data);
                    await refresh(s.id);
                    show("");
                  })}
                >
                  <label>
                    Workspace name
                    <input
                      name="name"
                      required
                      autoFocus
                      maxLength={80}
                      placeholder="e.g. Year 10 Physics"
                    />
                  </label>
                  <button className="primary">Create workspace</button>
                </form>
              )}
              {panel === "Users" && (
                <>
                  <form
                    onSubmit={submit(async (data) => {
                      await api("users", data);
                      setUsers(await api("users"));
                      show("");
                    })}
                  >
                    {credentials(true)}
                    <label>Role{roles()}</label>
                    <button className="primary">Add user</button>
                  </form>
                  {users
                    .filter((u) => u.id !== user.id)
                    .map((u) => (
                      <div key={u.id} className="line item">
                        {u.name}
                        {roles(u.role, (e) => {
                          const role = e.target.value;
                          e.target.value = u.role;
                          run(async () => {
                            await api("users/" + u.id + "/role", { role });
                            setUsers(await api("users"));
                            show("");
                          });
                        })}
                      </div>
                    ))}
                </>
              )}
              {panel === "Members" && (
                <>
                  <p>Administrators and the owner always have access.</p>
                  {users
                    .filter((u) => u.id !== w.owner && u.role !== "admin")
                    .map((u) => (
                      <label className="line item" key={u.id}>
                        {u.name} · {u.role}
                        <input
                          type="checkbox"
                          checked={detail.members.includes(u.id)}
                          onChange={(e) =>
                            run(async () => {
                              await api(base + "/member", {
                                id: u.id,
                                enabled: e.target.checked,
                              });
                              await refresh();
                            })
                          }
                        />
                      </label>
                    ))}
                </>
              )}
              {panel === "Documents" && (
                <>
                  {w.manage && (
                    <label className="upload">
                      <UploadSimple />
                      {busy ? "Processing…" : "Upload a document"}
                      <small>TXT, MD, DOCX or text PDF · Up to 200 MB</small>
                      <input
                        type="file"
                        accept=".txt,.md,.docx,.pdf"
                        onChange={(e) => {
                          const f = e.target.files[0];
                          e.target.value = "";
                          if (f)
                            run(async () => {
                              await api(
                                base +
                                  "/upload?name=" +
                                  encodeURIComponent(f.name),
                                f,
                              );
                              await refresh();
                            });
                        }}
                      />
                    </label>
                  )}
                                    <h3>From the library</h3>
                  {!detail.parts?.length && <p>No library parts in this workspace yet.</p>}
                  {detail.parts?.map((p) => (
                    <div className="line item" key={"part" + p.id}>
                      <Books />
                      <span className="grow">
                        {p.title} · {p.fileName}
                      </span>
                      {w.manage && (
                        <button
                          onClick={() =>
                            run(async () => {
                              await api(base + "/parts", { part: p.id, on: false });
                              await refresh();
                              if (staff) await loadLibrary();
                            })
                          }
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  ))}
                  {w.manage && library && (() => {
                    const available = [
                      ...library.files.flatMap((f) => f.parts.map((p) => ({ ...p, fileName: f.name }))),
                      ...library.sharedWithMe,
                    ].filter((p) => p.status.stage === "done" && !detail.parts?.some((x) => x.id === p.id));
                    return available.length ? (
                      <form
                        className="line"
                        style={{ gap: 6 }}
                        onSubmit={submit(async (v) => {
                          await api(base + "/parts", { part: Number(v.part), on: true });
                          await refresh();
                          await loadLibrary();
                        })}
                      >
                        <select name="part" required className="grow">
                          {available.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.title} · pp {p.first}–{p.last} · {p.fileName}
                              {p.ownerName ? " (from " + p.ownerName + ")" : ""}
                            </option>
                          ))}
                        </select>
                        <button className="primary">Add</button>
                      </form>
                    ) : (
                      <small>No other ready parts in your library. Process one in Library first.</small>
                    );
                  })()}
                  <h3>Uploaded to this workspace</h3>
                  
                  {!detail.docs.length && <p>No files yet.</p>}
                  {detail.docs.map((d) => (
                    <div className="line item" key={d.id}>
                      <FileText />
                      <span className="grow">{d.name}</span>
                      {w.manage && (
                        <button
                          aria-label="Delete file"
                          onClick={() =>
                            confirm(
                              "Remove this file from search? Previous chat excerpts will remain.",
                            ) &&
                            run(async () => {
                              await api(
                                base + "/docs/" + d.id,
                                undefined,
                                "DELETE",
                              );
                              await refresh();
                            })
                          }
                        >
                          <Trash />
                        </button>
                      )}
                    </div>
                  ))}
                </>
              )}
              
              {panel === "Library" && library && (
                <>
                  <label className="upload">
                    <UploadSimple />
                    Upload a textbook PDF to your library
                    <small>PDF · Up to 200 MB · nothing is processed until you choose pages</small>
                    <input
                      type="file"
                      accept=".pdf"
                      onChange={(e) => {
                        const f = e.target.files[0];
                        e.target.value = "";
                        if (f)
                          run(async () => {
                            await api("library/upload?name=" + encodeURIComponent(f.name), f);
                            await loadLibrary();
                          });
                      }}
                    />
                  </label>
                    
                  {!library.files.length && <p>Your library is empty.</p>}
                  {library.files.map((f) => (
                    <div key={f.id} className="item" style={{ borderTop: "1px solid #444", paddingTop: 10, marginTop: 10 }}>
                      <div className="line">
                        <strong className="grow">
                          <FileText /> {f.name}
                        </strong>
                        {admin && f.owner !== user.id && <small>({f.ownerName})</small>}
                        <button
                          aria-label="Delete file"
                          onClick={() =>
                            confirm("Delete this PDF and all its processed parts?") &&
                            run(async () => {
                              await api("library/" + f.id, undefined, "DELETE");
                              await loadLibrary();
                            })
                          }
                        >
                          <Trash />
                        </button>
                      </div>
                        
                      {f.parts.map((p) => (
                        <div key={p.id} style={{ marginLeft: 20, marginTop: 6 }}>
                          <div className="line">
                            <span className="grow">
                              {p.title} · pp {p.first}–{p.last}
                            </span>
                            <small>
                              {p.status.stage === "done"
                                ? "Ready"
                                : p.status.stage === "error"
                                  ? "Failed: " + p.status.message
                                  : "Processing…"}
                            </small>
                            {p.status.stage === "error" && (
                              <button
                                onClick={() =>
                                  run(async () => {
                                    await api("library/parts/" + p.id + "/process", {});
                                    await loadLibrary();
                                  })
                                }
                              >
                                Retry
                              </button>
                            )}
                            {["done", "error"].includes(p.status.stage) && (
                              <button
                                title="Remake chunks and search from saved results (seconds)"
                                onClick={() =>
                                  run(async () => {
                                    await api("library/parts/" + p.id + "/rebuild", {});
                                    await loadLibrary();
                                  })
                                }
                              >
                                Rebuild
                              </button>
                            )}
                            {p.status.stage === "done" && (
                              <button onClick={() => { setReview(p); show("Review"); }}>Review</button>
                            )}
                            <button
                              aria-label="Delete part"
                              onClick={() =>
                                confirm("Delete this processed part?") &&
                                run(async () => {
                                  await api("library/parts/" + p.id, undefined, "DELETE");
                                  await loadLibrary();
                                })
                              }
                            >
                              <Trash />
                            </button>
                          </div>
                          {p.status.stage === "done" && (
                            <div className="line" style={{ justifyContent: "flex-start", gap: 10, flexWrap: "wrap" }}>
                              <small>Share with:</small>
                              {users
                                .filter((t) => t.role !== "student" && t.id !== f.owner)
                                .map((t) => (
                                  <label key={t.id} style={{ display: "inline-flex", gap: 4 }}>
                                    <input
                                      type="checkbox"
                                      checked={p.shared.includes(t.id)}
                                      onChange={(e) =>
                                        run(async () => {
                                          await api("library/parts/" + p.id + "/share", { u: t.id, on: e.target.checked });
                                          await loadLibrary();
                                        })
                                      }
                                    />
                                    {t.name}
                                  </label>
                                ))}
                            </div>
                          )}
                        </div>
                      ))}

                      <form
                        className="line"
                        style={{ marginLeft: 20, marginTop: 6, gap: 6, flexWrap: "wrap" }}
                        onSubmit={submit(async (v) => {
                          await api("library/" + f.id + "/parts", {
                            title: v.title, first: Number(v.first), last: Number(v.last), model: v.model,
                          });
                          await loadLibrary();
                        })}
                      >
                        <input name="title" required placeholder="Part title, e.g. Ch 2.1 Motion" />
                        <input name="first" required type="number" min="1" placeholder="From page" style={{ width: 100 }} />
                        <input name="last" required type="number" min="1" placeholder="To page" style={{ width: 100 }} />
                        <input name="model" placeholder="OpenRouter model (optional)" />
                        <button className="primary">Process</button>
                      </form>
                    </div>
                  ))}

                  {library.sharedWithMe.length > 0 && (
                    <>
                      <h3>Shared with me</h3>
                      {library.sharedWithMe.map((p) => (
                        <div key={p.id} className="line item">
                          <span className="grow">
                            {p.title} · pp {p.first}–{p.last} · {p.fileName}
                          </span>
                          <small>from {p.ownerName}</small>
                        </div>
                      ))}
                    </>
                  )}
                </>
              )}

              {panel === "Review" && review && (
                <Review
                  part={review}
                  run={run}
                  done={async () => {
                    await loadLibrary();
                    setReview(null);
                    show("");
                  }}
                />
              )}
              
              {panel === "Settings" && (
                <Settings
                  w={w}
                  submit={submit}
                  save={async (data) => {
                    await api(base + "/settings", data);
                    await refresh();
                    show("");
                  }}
                  remove={() =>
                    confirm(
                      "Delete workspace, files and chats for everyone?",
                    ) &&
                    run(async () => {
                      await api(base, undefined, "DELETE");
                      await refresh();
                      show("");
                    })
                  }
                />
              )}
            </fieldset>
          </section>
        </div>
      )}
    </div>
  );
}
function Settings({ w, submit, save, remove }) {
    const [provider, set] = useState(w.provider);
  return (
    <form
      onSubmit={submit((data) =>
        save({ ...data, temperature: Number(data.temperature) }),
      )}
    >
      <label>
        Workspace name
        <input required name="name" defaultValue={w.name} />
      </label>
      <label>
        Response mode
        <select
          name="provider"
          value={provider}
          onChange={(e) => set(e.target.value)}
        >
          {Object.entries(providers).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </label>
      {provider === "search" ? (
        <p>Find exact passages locally using keywords. No API key required.</p>
      ) : (
        <>
          <label>
            Model name
            <input
              key={provider}
              name="model"
              required
              defaultValue={w.provider === provider ? w.model : ""}
              placeholder={
                provider === "ollama"
                  ? "Installed Ollama model"
                  : provider === "openrouter" ? "OpenRouter model, e.g. nvidia/nemotron-3.5-super-vl:free" : "OpenAI chat model"
              }
            />
          </label>
          <p>
            {provider === "ollama"
              ? "Uses Ollama on this computer at port 11434 by default."
              : "Cloud mode sends recent conversation, questions and retrieved text to " + providers[provider] + ". Requires the API key on the server."}
          </p>
        </>
      )}
      <label>
        Temperature
        <input
          type="number"
          name="temperature"
          min="0"
          max="1"
          step="0.1"
          defaultValue={w.temperature}
        />
      </label>
      <div className="line">
        <button type="button" className="danger" onClick={remove}>
          Delete workspace
        </button>
        <button className="primary">Save settings</button>
      </div>
    </form>
  );
}
