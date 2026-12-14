"use client";
import { useEffect, useRef } from "react";
import { useLang } from "./LangProvider";
import { sanitizeCmsHtml } from "@/lib/sanitize";

// One button of the toolbar. It is made here, outside RichText: a component made inside another is a new component on every draw, and the
// buttons would be replaced each time the page around the editor drew again (a sticky header changing as the page scrolls does it), which
// takes the keyboard off the button that has it.
function ToolButton({ title, name, onRun, children }: { title: string; name?: string; onRun: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button" title={title} aria-label={name}
      // the mouse acts on pressing, so that the text keeps its selection; a press from the keyboard arrives as a click with no pointer
      // behind it (detail 0), and the click that follows a mouse press is left alone
      onMouseDown={(e) => { e.preventDefault(); onRun(); }}
      onClick={(e) => { if (e.detail === 0) onRun(); }}
    >{children}</button>
  );
}

// Lightweight WYSIWYG for Strapi CKEditor (HTML) fields. Edits & emits HTML.
export default function RichText({
  value, onChange, placeholder,
}: {
  value: string; onChange: (html: string) => void; placeholder?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { t } = useLang();

  // Sync external value (e.g. AI assist) without disturbing the caret while typing.
  useEffect(() => {
    const el = ref.current;
    if (el && document.activeElement !== el && el.innerHTML !== value) el.innerHTML = sanitizeCmsHtml(value);
  }, [value]);

  function cmd(command: string, arg?: string) {
    ref.current?.focus();
    document.execCommand(command, false, arg);
    if (ref.current) onChange(ref.current.innerHTML);
  }
  function link() {
    const url = window.prompt("URL:", "https://");
    if (url) cmd("createLink", url);
  }

  return (
    <div className="rt">
      <div className="rt-tb">
        <ToolButton title={t("rt.bold")} name={t("rt.bold")} onRun={() => cmd("bold")}>B</ToolButton>
        <ToolButton title={t("rt.italic")} name={t("rt.italic")} onRun={() => cmd("italic")}><span style={{ fontStyle: "italic" }}>I</span></ToolButton>
        <span className="div" />
        <ToolButton title={t("rt.h2")} onRun={() => cmd("formatBlock", "<h2>")}>H2</ToolButton>
        <ToolButton title={t("rt.h3")} onRun={() => cmd("formatBlock", "<h3>")}>H3</ToolButton>
        <ToolButton title="Paragraph" name="Paragraph" onRun={() => cmd("formatBlock", "<p>")}>¶</ToolButton>
        <span className="div" />
        <ToolButton title={t("rt.ul")} name={t("rt.ul")} onRun={() => cmd("insertUnorderedList")}>•</ToolButton>
        <ToolButton title={t("rt.ol")} name={t("rt.ol")} onRun={() => cmd("insertOrderedList")}>1.</ToolButton>
        <ToolButton title={t("rt.link")} name={t("rt.link")} onRun={link}>🔗</ToolButton>
        <span className="div" />
        <ToolButton title={t("rt.clear")} name={t("rt.clear")} onRun={() => cmd("removeFormat")}>⌫</ToolButton>
      </div>
      <div
        ref={ref}
        className="rt-area"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={placeholder || undefined}
        data-ph={placeholder || ""}
        onInput={(e) => onChange((e.target as HTMLDivElement).innerHTML)}
      />
    </div>
  );
}
