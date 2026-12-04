import pathlib, sys
out = pathlib.Path(sys.argv[1])
FONT = "ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"
themes = {
  "light": dict(bg="#FAF8F4", ink="#17191F", muted="#5E6472", faint="#E9E5DD", card="#FFFFFF", line="#D9D4CA", accent="#4A55D4", accent2="#E07B39", soft="#EEF0FD"),
  "dark":  dict(bg="#0E1015", ink="#F1F2F5", muted="#A0A6B3", faint="#22252E", card="#161921", line="#2C303B", accent="#8F98FF", accent2="#F0A06A", soft="#1C2040"),
}

# The mark: an outlined browser window with its tab, and two socket slots (design canvas, variation C2).
OUTLINE = "M8 24 Q8 18 14 18 H17 L19.5 12.5 Q20.5 10 23 10 H31 Q33.5 10 34.5 12.5 L37 18 H50 Q56 18 56 24 V48 Q56 54 50 54 H14 Q8 54 8 48 Z"

def mark(ink, slot, small=False):
    """The mark in a 64x64 box. `small` uses the heavier drawing made for 16-32 px."""
    if small:
        return (f'<path d="{OUTLINE}" fill="none" stroke="{ink}" stroke-width="6.5" stroke-linejoin="round"/>'
                f'<rect x="20.5" y="28" width="7" height="14" rx="3.5" fill="{slot}"/>'
                f'<rect x="36.5" y="28" width="7" height="14" rx="3.5" fill="{slot}"/>')
    return (f'<path d="{OUTLINE}" fill="none" stroke="{ink}" stroke-width="5" stroke-linejoin="round"/>'
            f'<rect x="21.5" y="29" width="5.5" height="12" rx="2.75" fill="{slot}"/>'
            f'<rect x="37" y="29" width="5.5" height="12" rx="2.75" fill="{slot}"/>')

def banner(t):
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="320" viewBox="0 0 1280 320" role="img" aria-label="Tabwire: let any AI agent use your web app">
  <rect width="1280" height="320" rx="24" fill="{t['bg']}"/>
  <g transform="translate(362 66) scale(2.6)">{mark(t['ink'], t['accent'])}</g>
  <text x="556" y="196" font-family="{FONT}" font-size="104" font-weight="700" letter-spacing="-3" fill="{t['ink']}">tabwire</text>
  <text x="640" y="266" text-anchor="middle" font-family="{FONT}" font-size="26" fill="{t['muted']}">Let any AI agent use your web app.</text>
</svg>
'''

def icon(t):
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64" role="img" aria-label="Tabwire">{mark(t['ink'], t['accent'])}</svg>
'''

def favicon():
    l, d = themes["light"], themes["dark"]
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <style>.ink{{stroke:{l['ink']}}} .slot{{fill:{l['accent']}}} @media (prefers-color-scheme: dark) {{ .ink{{stroke:{d['ink']}}} .slot{{fill:{d['accent']}}} }}</style>
  <path class="ink" d="{OUTLINE}" fill="none" stroke-width="6.5" stroke-linejoin="round"/>
  <rect class="slot" x="20.5" y="28" width="7" height="14" rx="3.5"/>
  <rect class="slot" x="36.5" y="28" width="7" height="14" rx="3.5"/>
</svg>
'''

def app_icon(t):
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" role="img" aria-label="Tabwire">
  <rect width="512" height="512" rx="114" fill="{t['accent']}"/>
  <g transform="translate(88 88) scale(5.25)">{mark("#FFFFFF", "#FFFFFF")}</g>
</svg>
'''

def card(x, y, w, h, t, title, lines, tag, highlight=False):
    stroke = t['accent'] if highlight else t['line']
    s = f'''  <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="18" fill="{t['card']}" stroke="{stroke}" stroke-width="{2.5 if highlight else 1.5}"/>
  <text x="{x+28}" y="{y+42}" font-family="{MONO}" font-size="14" letter-spacing="1.5" fill="{t['accent'] if highlight else t['muted']}">{tag}</text>
  <text x="{x+28}" y="{y+80}" font-family="{FONT}" font-size="26" font-weight="700" fill="{t['ink']}">{title}</text>
'''
    for i, line in enumerate(lines):
        s += f'''  <text x="{x+28}" y="{y+118+i*28}" font-family="{FONT}" font-size="18" fill="{t['muted']}">{line}</text>
'''
    return s

def arrow(x1, x2, y, t, label, sub):
    mid = (x1 + x2) / 2
    return f'''  <path d="M{x1+6} {y} H{x2-6}" stroke="{t['accent']}" stroke-width="3" stroke-linecap="round" fill="none"/>
  <path d="M{x2-16} {y-8} L{x2-6} {y} L{x2-16} {y+8}" stroke="{t['accent']}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
  <path d="M{x1+16} {y-8} L{x1+6} {y} L{x1+16} {y+8}" stroke="{t['accent']}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
  <text x="{mid}" y="{y-18}" text-anchor="middle" font-family="{FONT}" font-size="16" font-weight="600" fill="{t['ink']}">{label}</text>
  <text x="{mid}" y="{y+32}" text-anchor="middle" font-family="{FONT}" font-size="14" fill="{t['muted']}">{sub}</text>
'''

def diagram(t):
    W, H = 1280, 400
    cw, ch, y = 296, 236, 72
    xs = [40, 492, 944]
    s = f'''<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" role="img" aria-label="How Tabwire works: your AI app talks MCP to your relay on Cloudflare, which forwards each tool call over a WebSocket to your app's open browser tab.">
  <rect width="{W}" height="{H}" rx="24" fill="{t['bg']}"/>
'''
    s += card(xs[0], y, cw, ch, t, "Your AI", ["Claude, ChatGPT, Cursor", "VS Code, Claude Code", "Any MCP client"], "THE AGENT")
    s += card(xs[1], y, cw, ch, t, "Your relay", ["A Cloudflare Worker on", "your own free account", "One connector per app"], "THE BRIDGE", highlight=True)
    s += card(xs[2], y, cw, ch, t, "Your app's tab", ["Any web app with", "@tabwire/page", "Tools run with its own code"], "THE TOOLS")
    s += arrow(xs[0]+cw, xs[1], y+ch/2, t, "MCP", "HTTPS + OAuth")
    s += arrow(xs[1]+cw, xs[2], y+ch/2, t, "WebSocket", "your browsers only")
    s += f'''  <text x="{W/2}" y="{H-36}" text-anchor="middle" font-family="{FONT}" font-size="16" fill="{t['muted']}">Calls pass straight through. The relay runs on your own account and never stores your app's data.</text>
</svg>
'''
    return s

(out / "favicon.svg").write_text(favicon())
(out / "app-icon.svg").write_text(app_icon(themes["light"]))
for name, t in themes.items():
    (out / f"icon-{name}.svg").write_text(icon(t))
    (out / f"banner-{name}.svg").write_text(banner(t))
    (out / f"how-it-works-{name}.svg").write_text(diagram(t))
print("ok")
