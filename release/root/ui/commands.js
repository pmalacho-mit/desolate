// desolate's Commands page (commands.html). Every command's JSON Schema comes from the state
// service (/commands.json, shared/commands.ts); the search and the command line a form makes
// are the service's too (/commands/search, /commands/line), so the page holds no copy of their
// rules. The stack's own names (domains, workspaces, repositories, a domain's secret names and
// branches) come from the dashboard's /state, and are offered as suggestions; any value may be
// typed. Nothing is run, and nothing from the stack is set as HTML: textContent only.
"use strict";
const key = window.desolateKey;
let schemas = [];
let state = null;
let chosen = null;

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (name === "class") node.className = value;
    else if (name.startsWith("on") && typeof value === "function") node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return node;
};
const ask = async (path, options = {}) => {
  const answer = await fetch(path, { credentials: "same-origin", ...options, headers: { ...key.headers, ...(options.headers || {}) } });
  if (answer.status === 401) throw new Error("this browser is not signed in: on the Mac, desolate ui --open");
  return answer.json();
};
const idOf = (schema) => schema.$id.slice("desolate:".length);

// ---- the stack's names, for the suggestions
const domainOf = (slug) => (state && state.domains || []).find((d) => d.slug === slug);
/** What a field of this kind could name, here: names only. `form` gives the domain a secret's
 *  or a branch's field is of. */
const suggestions = (property, form) => {
  const domains = state && state.domains || [];
  const kind = property["x-kind"];
  if (kind === "domain") return domains.map((d) => d.slug);
  if (kind === "workspace") return domains.flatMap((d) => d.workspaces.map((w) => `${d.slug}/${w.workspace}`));
  if (kind === "place") return domains.flatMap((d) => [d.slug, ...d.workspaces.map((w) => `${d.slug}/${w.workspace}`)]);
  if (kind === "repo") return [...new Set([...(state && state.repos || []).map((r) => r.repo), ...domains.flatMap((d) => d.repos)])];
  const domain = domainOf(form ? valueOf(form, property["x-of"] || "domain") : "");
  if (kind === "secret") return domain ? domain.secrets.map((s) => s.name) : [];
  if (kind === "branch") return domain && domain.branches ? [...new Set(domain.branches.items.map((b) => b.branch))] : [];
  return [];
};
const valueOf = (form, name) => {
  const input = form.querySelector(`[data-field="${CSS.escape(name)}"] input, [data-field="${CSS.escape(name)}"] select`);
  return input ? input.value : "";
};
let lists = 0;
/** A text field with the stack's names offered under it; anything may be typed. */
const textInput = (name, property, form) => {
  const list = el("datalist", { id: `names-${++lists}` });
  const input = el("input", { type: "text", list: list.id, autocomplete: "off", spellcheck: "false", placeholder: property.title, "aria-label": name });
  const offer = () => {
    list.replaceChildren(...suggestions(property, form).map((value) => {
      const option = document.createElement("option");
      option.value = value;
      return option;
    }));
  };
  input.addEventListener("focus", offer);
  offer();
  return [input, list];
};

// ---- the form
const fieldsOf = (form) => {
  const fields = {};
  for (const field of form.querySelectorAll("[data-field]")) {
    const name = field.dataset.field;
    const inputs = [...field.querySelectorAll("input, select")];
    if (inputs[0] && inputs[0].type === "checkbox") fields[name] = inputs[0].checked;
    else if (field.dataset.many) fields[name] = inputs.map((i) => i.value);
    else fields[name] = inputs[0] ? inputs[0].value : "";
  }
  return fields;
};
const fieldFor = (name, property, required, form) => {
  const hint = el("span", { class: "hint" }, [property.description, required ? null : "(optional)"].filter(Boolean).join(" "));
  if (property.type === "boolean")
    return el("div", { class: "field check", "data-field": name }, el("input", { type: "checkbox", id: `f-${name}` }), el("label", { for: `f-${name}` }, name), hint);
  const one = () => {
    const item = property.type === "array" ? property.items : property;
    if (item.enum) {
      const select = el("select", { "aria-label": name });
      select.append(el("option", { value: "" }, required ? "choose one" : "(none)"), ...item.enum.map((v) => el("option", { value: v }, v)));
      return [select];
    }
    return textInput(name, property, form);
  };
  if (property.type === "array") {
    const many = el("div", { class: "many" }, ...one());
    const more = el("button", { type: "button", class: "quiet small", onclick: () => { many.append(...one()); many.querySelector("input:last-of-type, select:last-of-type").focus(); } }, "Add another");
    return el("div", { class: "field", "data-field": name, "data-many": "1" }, el("label", {}, name), many, el("div", {}, more), hint);
  }
  return el("div", { class: "field", "data-field": name }, el("label", {}, name === "--" ? "-- command" : name), ...one(), hint);
};

let asking = null;
/** The command line the form makes, from the service; the last asked is the one shown. */
const showLine = async (form, output, needs, copy) => {
  if (asking) asking.abort();
  asking = new AbortController();
  try {
    const made = await ask("/commands/line", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: idOf(chosen), fields: fieldsOf(form) }), signal: asking.signal });
    if (made.error) {
      output.textContent = "";
      needs.textContent = made.error;
      copy.disabled = true;
      return;
    }
    output.textContent = made.line;
    needs.textContent = made.missing.length ? `still needed: ${made.missing.join(", ")}` : "";
    copy.disabled = made.missing.length > 0;
  } catch (error) {
    if (error.name !== "AbortError") needs.textContent = error.message;
  }
};

const choose = (schema) => {
  chosen = schema;
  for (const button of document.querySelectorAll("#found button")) button.setAttribute("aria-current", String(button.dataset.id === idOf(schema)));
  const form = el("form", { autocomplete: "off" });
  form.addEventListener("submit", (event) => event.preventDefault());
  for (const name of schema["x-order"]) form.append(fieldFor(name, schema.properties[name], schema.required.includes(name), form));
  const output = el("output", { "aria-label": "the command line" });
  const needs = el("p", { class: "needs" });
  const copy = el("button", { type: "button", class: "small" }, "Copy");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(output.textContent);
      copy.textContent = "Copied";
    } catch {
      // A browser that will not let this page write the clipboard: the line, selected, to copy.
      getSelection().selectAllChildren(output);
      copy.textContent = "Selected: copy it";
    }
  });
  const update = () => { copy.textContent = "Copy"; showLine(form, output, needs, copy); };
  form.addEventListener("input", update);
  form.addEventListener("change", update);
  form.addEventListener("click", (event) => { if (event.target.matches("button")) update(); });
  document.getElementById("chosen").replaceChildren(
    el("h3", {}, schema.title),
    el("p", { class: "sub" }, schema["x-summary"]),
    el("p", {}, schema.description),
    el("code", { class: "usage" }, schema["x-usage"]),
    form,
    el("div", { class: "line" }, output, copy),
    needs,
    el("p", { class: "sub" }, "Run it in a terminal on this Mac. This page runs nothing."),
  );
  update();
};

// ---- the list, and the search over it
const list = (ids) => {
  const byId = new Map(schemas.map((s) => [idOf(s), s]));
  const found = document.getElementById("found");
  found.replaceChildren(...ids.filter((id) => byId.has(id)).map((id) => {
    const schema = byId.get(id);
    return el("li", {}, el("button", { type: "button", "data-id": id, "aria-current": String(chosen === schema), onclick: () => { location.hash = encodeURIComponent(id); } },
      el("span", { class: "words" }, id), el("span", { class: "summary" }, schema["x-summary"])));
  }));
  if (!ids.length) found.replaceChildren(el("li", { class: "sub" }, "No command matches those words. desolate help lists every one."));
};
let searching = null;
const find = async (query) => {
  if (searching) searching.abort();
  searching = new AbortController();
  try {
    list(await ask(`/commands/search?q=${encodeURIComponent(query)}`, { signal: searching.signal }));
  } catch (error) {
    if (error.name !== "AbortError") document.getElementById("found").replaceChildren(el("li", { class: "warn" }, error.message));
  }
};
const fromHash = () => {
  const id = decodeURIComponent(location.hash.slice(1));
  const schema = schemas.find((s) => idOf(s) === id);
  if (schema) choose(schema);
};

document.getElementById("find").addEventListener("input", (event) => find(event.target.value));
window.addEventListener("hashchange", fromHash);
// The stack's names as they are now, when the person comes back to the page.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible") state = await ask("/state").catch(() => state);
});
(async () => {
  try {
    [schemas, state] = await Promise.all([ask("/commands.json"), ask("/state").catch(() => null)]);
  } catch (error) {
    document.getElementById("found").replaceChildren(el("li", { class: "warn" }, error.message));
    return;
  }
  list(schemas.map(idOf));
  fromHash();
  document.getElementById("find").focus();
})();
