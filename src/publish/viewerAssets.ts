export const VIEWER_INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none';" />
  <title>Digital Garden</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <header class="header">
    <div>
      <h1 id="garden-title">Digital Garden</h1>
      <p id="garden-desc" class="muted"></p>
    </div>
    <div class="header-meta">
      <a class="pill" href="./garden.json">garden.json</a>
      <span id="garden-updated" class="muted"></span>
    </div>
  </header>

  <main class="layout">
    <aside class="sidebar">
      <input id="search-input" type="search" placeholder="Filter notes..." autocomplete="off" />
      <div id="note-count" class="muted small"></div>
      <ul id="note-list" class="note-list"></ul>
    </aside>
    <section class="content">
      <div id="note-header" class="note-header"></div>
      <pre id="note-body" class="note-body">Select a note to read.</pre>
    </section>
  </main>

  <footer class="footer muted small">
    Compiled with <a href="https://github.com/bozp-pzob/digital-gardener" rel="noopener noreferrer">Digital Gardener</a>
  </footer>

  <script src="./reader.js" defer></script>
</body>
</html>
`;

export const VIEWER_STYLES_CSS = `:root {
  --bg: #ffffff;
  --fg: #111827;
  --muted: #6b7280;
  --panel: #f9fafb;
  --border: #e5e7eb;
  --accent: #059669;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0b0f14;
    --fg: #f3f4f6;
    --muted: #9ca3af;
    --panel: #111827;
    --border: #1f2937;
    --accent: #34d399;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: var(--bg);
  color: var(--fg);
  line-height: 1.55;
}
.header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
  padding: 1.25rem 1.5rem;
  border-bottom: 1px solid var(--border);
}
.header h1 { margin: 0; font-size: 1.35rem; }
.header p { margin: 0.25rem 0 0; }
.header-meta { display: flex; flex-direction: column; align-items: flex-end; gap: 0.35rem; }
.pill {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.8rem;
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  color: var(--accent);
  text-decoration: none;
}
.layout {
  display: grid;
  grid-template-columns: minmax(220px, 300px) 1fr;
  min-height: calc(100vh - 130px);
}
@media (max-width: 720px) {
  .layout { grid-template-columns: 1fr; }
}
.sidebar {
  border-right: 1px solid var(--border);
  padding: 1rem;
  background: var(--panel);
}
#search-input {
  width: 100%;
  padding: 0.5rem 0.65rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--fg);
  margin-bottom: 0.5rem;
}
.note-list {
  list-style: none;
  padding: 0;
  margin: 0.5rem 0 0;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}
.note-btn {
  width: 100%;
  text-align: left;
  padding: 0.55rem 0.65rem;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--fg);
  cursor: pointer;
}
.note-btn:hover, .note-btn.active {
  border-color: var(--accent);
  background: var(--bg);
}
.note-kind {
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--accent);
}
.content { padding: 1.5rem; overflow-x: auto; }
.note-header { margin-bottom: 1rem; border-bottom: 1px solid var(--border); padding-bottom: 0.75rem; }
.note-body {
  white-space: pre-wrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.9rem;
  margin: 0;
}
.muted { color: var(--muted); }
.small { font-size: 0.82rem; }
.footer {
  padding: 0.75rem 1.5rem;
  border-top: 1px solid var(--border);
  text-align: center;
}
.footer a { color: var(--accent); }
`;

export const VIEWER_READER_JS = `"use strict";
(function () {
  const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/;
  const titleEl = document.getElementById("garden-title");
  const descEl = document.getElementById("garden-desc");
  const updatedEl = document.getElementById("garden-updated");
  const countEl = document.getElementById("note-count");
  const listEl = document.getElementById("note-list");
  const searchEl = document.getElementById("search-input");
  const headerEl = document.getElementById("note-header");
  const bodyEl = document.getElementById("note-body");

  let allNotes = [];
  let activeSlug = null;

  function renderList(filter) {
    const q = (filter || "").trim().toLowerCase();
    const filtered = allNotes.filter(function (n) {
      if (!q) return true;
      const haystack = [n.title, n.slug, n.kind].concat(n.tags || []).join(" ").toLowerCase();
      return haystack.indexOf(q) !== -1;
    });

    countEl.textContent = filtered.length + " note(s)";
    listEl.replaceChildren();

    for (const note of filtered) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "note-btn" + (note.slug === activeSlug ? " active" : "");

      const kindSpan = document.createElement("div");
      kindSpan.className = "note-kind";
      kindSpan.textContent = note.kind + " · v" + note.version;

      const titleDiv = document.createElement("div");
      titleDiv.textContent = note.title;

      btn.appendChild(kindSpan);
      btn.appendChild(titleDiv);
      btn.addEventListener("click", function () {
        selectNote(note);
      });
      li.appendChild(btn);
      listEl.appendChild(li);
    }
  }

  async function selectNote(note) {
    if (!SLUG_RE.test(note.slug)) {
      bodyEl.textContent = "Invalid note slug.";
      return;
    }
    activeSlug = note.slug;
    renderList(searchEl.value);

    headerEl.replaceChildren();
    const h2 = document.createElement("h2");
    h2.textContent = note.title;
    const meta = document.createElement("div");
    meta.className = "muted small";
    meta.textContent = note.slug + " · " + note.kind + " · v" + note.version + " · " + note.updated;
    headerEl.appendChild(h2);
    headerEl.appendChild(meta);

    bodyEl.textContent = "Loading...";
    try {
      const resp = await fetch("./notes/" + encodeURIComponent(note.slug) + ".md");
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const md = await resp.text();
      bodyEl.textContent = md;
      window.location.hash = "#" + note.slug;
    } catch (err) {
      bodyEl.textContent = "Failed to load note: " + (err && err.message ? err.message : String(err));
    }
  }

  async function boot() {
    try {
      const resp = await fetch("./garden.json");
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const manifest = await resp.json();
      titleEl.textContent = manifest.title || "Digital Garden";
      document.title = manifest.title || "Digital Garden";
      descEl.textContent = manifest.description || "";
      updatedEl.textContent = manifest.updated ? "Updated " + manifest.updated : "";
      allNotes = Array.isArray(manifest.notes) ? manifest.notes : [];
      renderList("");

      const initialSlug = window.location.hash.replace(/^#/, "");
      const initial = allNotes.find(function (n) { return n.slug === initialSlug; }) || allNotes[0];
      if (initial) {
        await selectNote(initial);
      } else {
        bodyEl.textContent = "No published notes yet.";
      }
    } catch (err) {
      bodyEl.textContent = "Failed to load garden.json: " + (err && err.message ? err.message : String(err));
    }
  }

  searchEl.addEventListener("input", function () {
    renderList(searchEl.value);
  });

  void boot();
})();
`;
