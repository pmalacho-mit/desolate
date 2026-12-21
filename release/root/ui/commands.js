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
/** A text field with the stack's names offered in a list under it, as it is typed; anything
 *  may be typed. Up and Down move through the list, Enter takes one, Escape closes it. */
const textInput = (name, property, form) => {
  const input = el("input", { type: "text", autocomplete: "off", spellcheck: "false", placeholder: property.title, "aria-label": name, role: "combobox", "aria-expanded": "false" });
  const menu = el("ul", { class: "suggest", role: "listbox", hidden: true });
  let at = -1;
  const items = () => [...menu.children];
  const close = () => { menu.hidden = true; at = -1; input.setAttribute("aria-expanded", "false"); };
  const mark = () => items().forEach((item, i) => item.setAttribute("aria-selected", String(i === at)));
  const take = (value) => {
    input.value = value;
    close();
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const open = () => {
    const typed = input.value.toLowerCase();
    const names = suggestions(property, form).filter((value) => value.toLowerCase().includes(typed) && value !== input.value);
    menu.replaceChildren(...names.slice(0, 50).map((value) => el("li", { role: "option", onmousedown: (event) => { event.preventDefault(); take(value); } }, value)));
    at = -1;
    menu.hidden = names.length === 0;
    input.setAttribute("aria-expanded", String(!menu.hidden));
  };
  input.addEventListener("focus", open);
  input.addEventListener("input", (event) => { if (event.isTrusted) open(); });
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (event) => {
    if (menu.hidden) {
      if (event.key === "ArrowDown") open();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      at = Math.max(0, Math.min(items().length - 1, at + (event.key === "ArrowDown" ? 1 : -1)));
      mark();
      items()[at].scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && at >= 0) {
      event.preventDefault();
      take(items()[at].textContent);
    } else if (event.key === "Escape") close();
  });
  return [el("div", { class: "combo" }, input, menu)];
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
  // A flag the command cannot be without (`secret copy --all`) is in its line always: shown on.
  if (property.type === "boolean")
    return el("div", { class: "field check", "data-field": name }, el("input", { type: "checkbox", id: `f-${name}`, checked: required, disabled: required }), el("label", { for: `f-${name}` }, name),
      required ? el("span", { class: "hint" }, "always: it is what makes this command") : hint);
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
    const more = el("button", { type: "button", class: "quiet small", onclick: () => { many.append(...one()); [...many.querySelectorAll("input, select")].pop().focus(); } }, "Add another");
    return el("div", { class: "field", "data-field": name, "data-many": "1" }, el("label", {}, name), many, el("div", {}, more), hint);
  }
  return el("div", { class: "field", "data-field": name }, el("label", {}, name === "--" ? "-- command" : name), ...one(), hint);
};

let asking = null;
/** The command line the form makes, from the service; the last asked is the one shown. */
const showLine = async (form, output, needs, copy) => {
  if (asking) asking.abort();
  asking = new AbortController();
  // Until the new line comes, nothing to copy: the one shown was for what the form held before.
  const none = (why) => {
    output.textContent = "";
    output.hidden = true;
    copy.disabled = true;
    needs.textContent = why;
  };
  none("");
  try {
    const made = await ask("/commands/line", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: idOf(chosen), fields: fieldsOf(form) }), signal: asking.signal });
    if (made.error || typeof made.line !== "string") return none(made.error || (made.missing && made.missing.length ? `still needed: ${made.missing.join(", ")}` : ""));
    // No line until it is whole: what is missing is said beside it, never put in it.
    output.textContent = made.line;
    output.hidden = false;
    copy.disabled = false;
  } catch (error) {
    if (error.name !== "AbortError") none(error.message);
  }
};

/** What running the command risks, above its form: each risk with its level in words (and a
 *  mark and border of its own), so that nothing rests on colour alone. None: nothing drawn. */
const risksOf = (schema) => {
  const risks = schema["x-risks"] || [];
  if (!risks.length) return null;
  return el("section", { class: "risks", "aria-label": "what it risks" },
    el("h4", {}, "Before you run it"),
    el("ul", {}, ...risks.map((risk) => {
      const undone = risk.level === "cannot be undone";
      return el("li", { class: undone ? "risk undone" : "risk know" },
        el("strong", {}, undone ? "Cannot be undone: " : "Know this: "), risk.text);
    })));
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
    risksOf(schema),
    form,
    el("div", { class: "line" }, output, copy),
    needs,
    el("p", { class: "sub" }, "Run it in a terminal on this Mac. This page runs nothing."),
  );
  update();
  const first = form.querySelector("input, select");
  if (first && document.activeElement !== document.getElementById("find")) first.focus();
};

// ---- the list, and the search over it
/** How many of a search's matches are shown before the cut: the rest match only in part (a
 *  word as common as "domain"), and wait behind a button. */
const BEST = 5;
const entry = (schema) => {
  const id = idOf(schema);
  return el("li", {}, el("button", { type: "button", "data-id": id, "aria-current": String(chosen === schema), onclick: () => open(id) },
    el("span", { class: "words" }, id), el("span", { class: "summary" }, schema["x-summary"])));
};
const list = (ids, searched) => {
  const byId = new Map(schemas.map((s) => [idOf(s), s]));
  const found = document.getElementById("found");
  const shown = ids.filter((id) => byId.has(id)).map((id) => byId.get(id));
  if (!shown.length) return found.replaceChildren(el("li", { class: "sub" }, "No command matches those words. Clear the box to see every one."));
  if (!searched || shown.length <= BEST) return found.replaceChildren(...shown.map(entry));
  const rest = shown.slice(BEST);
  const more = el("li", { class: "cut" }, el("button", { type: "button", class: "quiet small", onclick: () => more.replaceWith(el("li", { class: "cut sub" }, "Matched in part:"), ...rest.map(entry)) }, `${rest.length} more that match in part`));
  found.replaceChildren(el("li", { class: "cut sub" }, "Best matches:"), ...shown.slice(0, BEST).map(entry), more);
};
/** A command's form, by its address (#<id>), so Back returns to the one before. */
const open = (id) => {
  const hash = `#${encodeURIComponent(id)}`;
  if (location.hash === hash) fromHash();
  else location.hash = hash;
};
let searching = null;
const find = async (query) => {
  if (searching) searching.abort();
  searching = new AbortController();
  try {
    list(await ask(`/commands/search?q=${encodeURIComponent(query)}`, { signal: searching.signal }), query.trim() !== "");
  } catch (error) {
    if (error.name !== "AbortError") document.getElementById("found").replaceChildren(el("li", { class: "warn" }, error.message));
  }
};
const fromHash = () => {
  let id = "";
  try {
    id = decodeURIComponent(location.hash.slice(1));
  } catch {
    return; // an address edited by hand (#%): no command
  }
  const schema = schemas.find((s) => idOf(s) === id);
  if (schema) choose(schema);
};

document.getElementById("find").addEventListener("input", (event) => find(event.target.value));
// Enter in the box opens the first match; Down goes into the list, and Up and Down move in it.
document.getElementById("find").addEventListener("keydown", (event) => {
  const first = document.querySelector("#found button[data-id]");
  if (event.key === "Enter" && first) { event.preventDefault(); first.click(); }
  if (event.key === "ArrowDown" && first) { event.preventDefault(); first.focus(); }
});
document.getElementById("found").addEventListener("keydown", (event) => {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const buttons = [...document.querySelectorAll("#found button")];
  const at = buttons.indexOf(document.activeElement);
  if (at < 0) return;
  event.preventDefault();
  if (event.key === "ArrowUp" && at === 0) document.getElementById("find").focus();
  else (buttons[at + (event.key === "ArrowDown" ? 1 : -1)] || buttons[at]).focus();
});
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
  list(schemas.map(idOf), false);
  fromHash();
  document.getElementById("find").focus();
})();
