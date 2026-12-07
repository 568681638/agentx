# uni-agent UI guidelines

- Keep new and updated UI consistent with the existing plugin. Reuse `chat.html` theme variables, icons, control styles, spacing, and focus indicators. Apply the same visual treatment in light and dark modes.
- Use themed plugin UI for content previews, including tooltips and popovers. Keep previews readable, inside the viewport, and accessible by keyboard.
- Check new UI at normal and narrow widths. Long text should wrap or truncate inside its own region, and interactive controls should stay reachable.

## Reference products

- The project is a derivative of **Claude Code GUI (cc gui)** and **VS Code**: cc gui defines the session/agent/chat/terminal behaviour, VS Code defines the editor UI (explorer, tabs, breadcrumb, source control).
- When the user names a reference ("do it like VS Code", "参考 X"), match that product's actual UI and interaction. Do not substitute a self-invented approximation. Reuse its open-source assets (for example VS Code's Seti icon theme) with attribution.
- Only deviate when the reference has no equivalent or a project constraint forbids it (no Node at runtime, single-page HTML/CSS/JS), and explain the difference in the reply.
- Details: `docs/conventions.md`.
