"use client";

import { useEffect, useRef, useState } from "react";
import { resolveEventLifecycle } from "@/lib/events/lifecycle";
import EventHero from "../public/EventHero";
import { EVENT_THEMES, normalizeBackground, resolveEventTheme } from "@/lib/events/config";
import type { EventInput, InvitationBackground } from "@/types/event";

const categories = ["Classic", "Traditional", "Floral", "Cinematic", "Modern"] as const;
const control = "field-surface min-h-11 w-full px-3 text-base";

function HeroPreview({ event, mobile }: { event: EventInput; mobile: boolean }) {
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ scale: 0, height: 240 });
  const width = mobile ? 375 : 1080;
  useEffect(() => {
    const resize = () => {
      if (!frame.current || !canvas.current) return;
      const scale = frame.current.clientWidth / width;
      setSize({ scale, height: canvas.current.offsetHeight * scale });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(frame.current);
    observer.observe(canvas.current);
    resize();
    return () => observer.disconnect();
  }, [width]);
  return (
    <div ref={frame} role="img" aria-label={`Invitation preview. ${resolveEventTheme(event.theme).label}, ${mobile ? "mobile" : "desktop"}. ${event.presentation.headline || event.title}. ${event.presentation.message}`} className="relative mx-auto w-full overflow-hidden border border-white/10"
      style={{ maxWidth: mobile ? 320 : undefined, height: size.height }}>
      <div ref={canvas} inert className="invitation-preview absolute left-0 top-0 origin-top-left" style={{ width, transform: `scale(${size.scale})` }}>
        <EventHero event={{ ...event, title: event.title || "Your event title" }} lifecycle={resolveEventLifecycle(event)} preview />
      </div>
    </div>
  );
}

export default function InvitationDesigner({ event, onDesign }: {
  event: EventInput;
  onDesign: (theme: string, background?: InvitationBackground) => void;
}) {
  const [draft, setDraft] = useState<Pick<EventInput, "theme" | "background"> | null>(null);
  const selected = resolveEventTheme(event.theme);
  const design = draft ? resolveEventTheme(draft.theme) : selected;
  const background = draft ? draft.background : event.background;
  const [category, setCategory] = useState<string>(selected.category);
  const [mobile, setMobile] = useState(true);
  const options = normalizeBackground(background);
  function update<K extends keyof InvitationBackground>(key: K, value: InvitationBackground[K]) {
    const next = { ...options, [key]: value };
    if (draft) setDraft({ ...draft, background: next });
    else onDesign(selected.value, next);
  }
  return (
    <div className="grid gap-6">
      <label className="grid gap-2 text-sm">Design collection
        <select className={control} value={category} onChange={e => setCategory(e.target.value)}>
          {categories.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {EVENT_THEMES.filter(t => t.category === category).map(t => (
          <button type="button" key={t.value} aria-pressed={design.value === t.value}
            className="overflow-hidden border border-white/15 text-left aria-pressed:border-[#cbaa68]" onClick={() => setDraft(t.value === selected.value ? null : { theme: t.value, background: event.background })}>
            <span className="block h-20" style={{ backgroundColor: t.color }}>
              {t.category !== "Classic" && (
                // eslint-disable-next-line @next/next/no-img-element
                <img alt="" loading="lazy" src={`/invitations/${t.value}.webp`} className="h-full w-full object-cover object-right" />
              )}
            </span>
            <span className="block p-2 text-sm">{t.label}</span>
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-serif text-xl">{design.label}</span>
        <button type="button" className="min-h-11 border border-white/20 px-3 text-sm" onClick={() => setMobile(!mobile)}>
          {mobile ? "Preview desktop" : "Preview mobile"}
        </button>
      </div>
      <HeroPreview event={{ ...event, theme: design.value, background }} mobile={mobile} />
      <div>
        <button type="button" disabled={!draft} className="btn-primary min-h-11" onClick={() => { if (draft) onDesign(draft.theme, draft.background); setDraft(null); }}>
          {draft ? "Use this design" : "Selected design"}
        </button>
      </div>
      <div className="grid gap-5 sm:grid-cols-2">
        <label className="grid gap-2 text-sm sm:col-span-2">Overlay strength · {options.overlay}%
          <input className="min-h-11 w-full accent-[#cbaa68]" type="range" min="0" max="100" value={options.overlay} onChange={e => update("overlay", Number(e.target.value))} />
        </label>
        {(["position", "mobilePosition"] as const).map(key => (
          <label key={key} className="grid gap-2 text-sm">{key === "position" ? "Desktop photo crop" : "Mobile photo crop"}
            <select className={control} value={options[key]} onChange={e => update(key, e.target.value as InvitationBackground["position"])}>
              {["left", "center", "right"].map(pos => <option key={pos} value={pos}>{pos}</option>)}
            </select>
          </label>
        ))}
        {design.category === "Cinematic" && <label className="flex min-h-11 items-center gap-3 text-sm">
          <input type="checkbox" checked={options.animated} onChange={e => update("animated", e.target.checked)} /> Animate background
        </label>}
      </div>
    </div>
  );
}
