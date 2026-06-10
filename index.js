const { Plugin, Dialog, Setting, fetchSyncPost, showMessage } = require("siyuan");

const STORAGE_KEY = "card-link-config";
const ZWSP = "​";

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

// The kernel proxies with a Go HTTP client, which bot-protection (Cloudflare,
// Amazon, Reddit...) fingerprints easily: a browser User-Agent gets served a
// challenge shell without any OG tags. But those same sites serve full
// metadata to link-preview crawlers — that's how social previews work — so
// "crawler" mode impersonates facebookexternalhit and is tried FIRST.
//
// NOTE: never send a `payload` with GET — Google and others reject GET
// requests that carry a body with 400 Bad Request.
const USER_AGENTS = {
  crawler: "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
  browser:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};

async function forwardProxy(url, ua = "crawler", redirectsLeft = 5) {
  const resp = await fetchSyncPost("/api/network/forwardProxy", {
    url,
    method: "GET",
    timeout: 10000,
    headers: [
      { "User-Agent": USER_AGENTS[ua] || ua },
      { "Accept-Language": "en-US,en;q=0.9" },
      { "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
    ],
  });
  if (resp.code !== 0 || !resp.data) {
    return null;
  }
  const status = resp.data.status;
  // The kernel only follows 3 redirects; follow the rest ourselves.
  if (status >= 300 && status < 400 && redirectsLeft > 0) {
    const headers = resp.data.headers || {};
    const locKey = Object.keys(headers).find((k) => k.toLowerCase() === "location");
    const loc = locKey && headers[locKey] && headers[locKey][0];
    if (loc) {
      try {
        return forwardProxy(new URL(loc, url).href, ua, redirectsLeft - 1);
      } catch (_) {
        return null;
      }
    }
  }
  if (Math.floor(status / 100) !== 2) {
    return null;
  }
  return resp.data.body;
}

async function fetchOEmbed(url) {
  const resp = await fetchSyncPost("/api/network/forwardProxy", {
    url: `https://noembed.com/embed?url=${encodeURIComponent(url)}`,
    method: "GET",
    timeout: 8000,
    headers: [],
  });
  if (resp.code !== 0 || !resp.data || Math.floor(resp.data.status / 100) !== 2) {
    return null;
  }
  try {
    return JSON.parse(resp.data.body);
  } catch (_) {
    return null;
  }
}

function getYouTubeId(url) {
  const m = url.match(
    /(?:youtube\.com\/(?:watch\?.*v=|embed\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/
  );
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Metadata extraction
// ---------------------------------------------------------------------------

// DOM-based extraction (like Obsidian's auto-card-link) — regexes silently
// fail on apostrophes in content, multiline tags, unusual attribute order...
function extractMeta(html, url) {
  let doc;
  try {
    doc = new DOMParser().parseFromString(html, "text/html");
  } catch (_) {
    return null;
  }

  const content = (...selectors) => {
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      const v = el && el.getAttribute("content");
      if (v && v.trim()) return v.trim();
    }
    return "";
  };

  const title =
    content(
      'meta[property="og:title"]',
      'meta[name="og:title"]',
      'meta[name="twitter:title"]',
      'meta[property="twitter:title"]'
    ) || ((doc.querySelector("title") || {}).textContent || "").trim();

  const description = content(
    'meta[property="og:description"]',
    'meta[name="og:description"]',
    'meta[name="description"]',
    'meta[name="twitter:description"]',
    'meta[property="twitter:description"]'
  );

  let image = content(
    'meta[property="og:image"]',
    'meta[property="og:image:url"]',
    'meta[name="og:image"]',
    'meta[name="twitter:image"]',
    'meta[name="twitter:image:src"]',
    'meta[property="twitter:image"]'
  );

  let favicon = "";
  const iconEl = doc.querySelector(
    'link[rel="icon"], link[rel="shortcut icon"], link[rel~="icon"], link[rel="apple-touch-icon"]'
  );
  if (iconEl) favicon = (iconEl.getAttribute("href") || "").trim();

  let origin = "";
  let domain = "";
  try {
    const u = new URL(url);
    origin = u.origin;
    domain = u.hostname;
  } catch (_) {}

  // Resolve relative URLs against the full page URL (not just the origin,
  // so path-relative og:image values work too)
  try {
    if (image) image = new URL(image, url).href;
  } catch (_) { image = ""; }
  try {
    if (favicon) favicon = new URL(favicon, url).href;
  } catch (_) { favicon = ""; }
  if (!favicon && origin) favicon = origin + "/favicon.ico";

  return { title, description, image, favicon, domain };
}

// Combine partial results: keep base's fields, fill gaps from extra.
function mergeMeta(base, extra) {
  if (!base) return extra;
  if (!extra) return base;
  return {
    title: base.title || extra.title,
    description: base.description || extra.description,
    image: base.image || extra.image,
    favicon: base.favicon || extra.favicon,
    domain: base.domain || extra.domain,
  };
}

function fallbackMeta(url) {
  let domain = url;
  let favicon = "";
  try {
    const u = new URL(url);
    domain = u.hostname;
    favicon = u.origin + "/favicon.ico";
  } catch (_) {}
  return { title: domain, description: url, image: "", favicon, domain };
}

// ---------------------------------------------------------------------------
// Card HTML.
//
// Rendered inside the protyle-html shadow DOM, which sanitizes with DOMPurify
// (unless the user enabled "allow scripts in HTML blocks"): <style> tags,
// <script> and on* handlers are all stripped — only inline style attributes
// survive. So the card uses inline styles exclusively, and expand/collapse is
// a native <details>: the compact strip is the always-visible <summary>
// (clicking it toggles), and the expanded full-size image + full description
// live in the details body.
// ---------------------------------------------------------------------------

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildCardHTML(meta, url, mode) {
  const t = escapeHtml(meta.title || meta.domain || url);
  const d = escapeHtml(meta.description);
  const dm = escapeHtml(meta.domain);
  const safeUrl = escapeHtml(url);
  const img = meta.image ? escapeHtml(meta.image) : "";
  const fav = meta.favicon ? escapeHtml(meta.favicon) : "";
  const expandable = !!img || !!d;

  const S = {
    wrap: "border:1px solid var(--b3-border-color,#80808055);border-radius:8px;overflow:hidden",
    summary: "list-style:none;display:block;cursor:pointer;outline:none",
    strip: "display:flex;flex-direction:row;max-height:140px;position:relative",
    body: "flex:1;padding:12px 16px;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:4px",
    title:
      "font-size:15px;font-weight:600;line-height:1.4;color:var(--b3-theme-on-background,inherit);white-space:nowrap;text-overflow:ellipsis;overflow:hidden;text-decoration:none;display:block",
    desc: "font-size:13px;line-height:1.45;color:var(--b3-theme-on-surface,inherit);opacity:.75;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden",
    footer:
      "display:flex;align-items:center;gap:6px;font-size:12px;color:var(--b3-theme-on-surface,inherit);opacity:.55;margin-top:2px",
    favicon: "width:14px;height:14px;border-radius:2px",
    thumb: `width:200px;min-width:200px;background-image:url('${img}');background-size:cover;background-position:center`,
    hint: "position:absolute;top:6px;right:6px;width:22px;height:22px;display:flex;align-items:center;justify-content:center;border-radius:4px;background:var(--b3-theme-surface,#80808022);color:var(--b3-theme-on-surface,inherit);opacity:.5;font-size:12px",
    bigImgLink: "display:block;text-decoration:none",
    bigImg: `width:100%;height:clamp(10rem,28vw,22rem);background-image:url('${img}');background-size:cover;background-position:center`,
    fullDesc:
      "padding:12px 16px;font-size:13px;line-height:1.55;color:var(--b3-theme-on-surface,inherit);opacity:.85",
  };

  const strip = `<div style="${S.strip}"><div style="${S.body}"><a href="${safeUrl}" title="${safeUrl}" style="${S.title}">${t}</a>${d ? `<div style="${S.desc}">${d}</div>` : ""}<div style="${S.footer}">${fav ? `<img src="${fav}" style="${S.favicon}">` : ""}<span>${dm}</span></div></div>${img ? `<div style="${S.thumb}"></div>` : ""}${expandable ? `<div style="${S.hint}" title="Click card to expand/collapse">⤢</div>` : ""}</div>`;

  if (!expandable) {
    return `<div style="${S.wrap}">${strip}</div>`;
  }

  return `<div style="${S.wrap}"><details${mode === "expanded" ? " open" : ""}><summary style="${S.summary}">${strip}</summary>${img ? `<a href="${safeUrl}" style="${S.bigImgLink}"><div style="${S.bigImg}"></div></a>` : ""}${d ? `<div style="${S.fullDesc}">${d}</div>` : ""}</details></div>`;
}

// ---------------------------------------------------------------------------
// Insertion: build a native NodeHTMLBlock and splice it in where /card was
// typed, mirroring what Siyuan's own slash menu does (app/src/protyle/hint).
// ---------------------------------------------------------------------------

function buildHTMLBlock(id, innerHTML) {
  const lang = (window.siyuan && window.siyuan.languages) || {};
  const icons = `<div class="protyle-icons">
    <span aria-label="${lang.edit || "Edit"}" data-position="4north" class="ariaLabel protyle-icon protyle-icon--first protyle-action__edit"><svg><use xlink:href="#iconEdit"></use></svg></span>
    <span aria-label="${lang.more || "More"}" data-position="4north" class="ariaLabel protyle-icon protyle-action__menu protyle-icon--last"><svg><use xlink:href="#iconMore"></use></svg></span>
</div>`;
  const escapedContent = innerHTML
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  return `<div data-node-id="${id}" data-type="NodeHTMLBlock" class="render-node" data-subtype="block">${icons}<div><protyle-html data-content="${escapedContent}"></protyle-html><span style="position: absolute">${ZWSP}</span></div><div class="protyle-attr" contenteditable="false"></div></div>`;
}

module.exports = class CardLinkPlugin extends Plugin {
  onload() {
    this.data[STORAGE_KEY] = { defaultMode: "compact" };
    this.loadData(STORAGE_KEY + ".json").then((saved) => {
      if (saved && saved.defaultMode) {
        this.data[STORAGE_KEY].defaultMode = saved.defaultMode;
      }
    });

    this.setting = new Setting({
      confirmCallback: () => {
        const select = this.setting.element
          ? this.setting.element.querySelector("select")
          : null;
        this.data[STORAGE_KEY].defaultMode = select ? select.value : "compact";
        this.saveData(STORAGE_KEY + ".json", this.data[STORAGE_KEY]);
      },
    });
    this.setting.addItem({
      title: "Default card style",
      description:
        "Compact: collapsed horizontal card. Expanded: full image and description revealed.",
      createActionElement: () => {
        const select = document.createElement("select");
        select.className = "b3-select fn__flex-center fn__size200";
        select.innerHTML = `<option value="compact">Compact</option><option value="expanded">Expanded</option>`;
        select.value = this.data[STORAGE_KEY].defaultMode;
        return select;
      },
    });

    this.protyleSlash = [
      {
        filter: ["card", "Card Link", "插入卡片链接", "kplj", "cardlink", "link"],
        html: `<div class="b3-list-item__first"><span class="b3-list-item__text">${this.i18n.insertTitle}</span></div>`,
        id: "insertCardLink",
        callback: async (protyle, nodeElement) => {
          // The hint menu does NOT remove the typed "/card" text before
          // invoking plugin callbacks (it returns early), and the selection
          // still spans that text — capture and delete it synchronously,
          // before the dialog steals focus.
          let id = null;
          let oldHTML = null;
          if (nodeElement && nodeElement.getAttribute) {
            id = nodeElement.getAttribute("data-node-id");
            oldHTML = nodeElement.outerHTML;
            const sel = window.getSelection();
            if (sel.rangeCount > 0) {
              const range = sel.getRangeAt(0);
              if (nodeElement.contains(range.startContainer)) {
                range.deleteContents();
              }
            }
          }

          const commitSlashRemoval = () => {
            if (id && oldHTML && nodeElement.outerHTML !== oldHTML) {
              protyle.updateTransaction(id, nodeElement.outerHTML, oldHTML);
            }
          };

          const url = await this.promptURL();
          if (!url) {
            commitSlashRemoval();
            return;
          }

          const cardHTML = await this.fetchAndBuildCard(url);

          if (!id || !nodeElement.isConnected) {
            // No anchor block (shouldn't normally happen) — last resort.
            protyle.insert(buildHTMLBlock(window.Lute.NewNodeID(), cardHTML), true);
            return;
          }

          const editable = nodeElement.querySelector('[contenteditable="true"]');
          const isEmptyParagraph =
            nodeElement.getAttribute("data-type") === "NodeParagraph" &&
            editable &&
            editable.textContent.replace(new RegExp(ZWSP, "g"), "").trim() === "";

          if (isEmptyParagraph) {
            // Replace the now-empty paragraph in place (works inside list
            // items too, so the card stays in the bullet).
            nodeElement.outerHTML = buildHTMLBlock(id, cardHTML);
            const inserted = protyle.protyle.wysiwyg.element.querySelector(
              `[data-node-id="${id}"]`
            );
            protyle.updateTransaction(id, inserted.outerHTML, oldHTML);
          } else {
            // Block still has other content — insert the card right after it.
            const newId = window.Lute.NewNodeID();
            nodeElement.insertAdjacentHTML("afterend", buildHTMLBlock(newId, cardHTML));
            const inserted = protyle.protyle.wysiwyg.element.querySelector(
              `[data-node-id="${newId}"]`
            );
            protyle.transaction(
              [
                { action: "update", id, data: nodeElement.outerHTML },
                { action: "insert", id: newId, data: inserted.outerHTML, previousID: id },
              ],
              [
                { action: "delete", id: newId },
                { action: "update", id, data: oldHTML },
              ]
            );
          }
        },
      },
    ];
  }

  promptURL() {
    return new Promise((resolve) => {
      const dialog = new Dialog({
        title: this.i18n.insertTitle,
        content: `<div class="b3-dialog__content">
  <input class="b3-text-field fn__block" placeholder="https://example.com" spellcheck="false">
</div>
<div class="b3-dialog__action">
  <button class="b3-button b3-button--cancel">${this.i18n.cancel}</button>
  <div class="fn__space"></div>
  <button class="b3-button b3-button--text">${this.i18n.save}</button>
</div>`,
        width: "520px",
      });
      const input = dialog.element.querySelector("input");
      const btns = dialog.element.querySelectorAll(".b3-button");
      dialog.bindInput(input, () => btns[1].click());
      input.focus();
      btns[0].addEventListener("click", () => {
        dialog.destroy();
        resolve(null);
      });
      btns[1].addEventListener("click", () => {
        dialog.destroy();
        resolve(input.value.trim());
      });
    });
  }

  // Always returns card HTML — degrades to a minimal domain/favicon card
  // when metadata can't be fetched, instead of failing.
  async fetchAndBuildCard(url) {
    if (!/^https?:\/\//i.test(url)) {
      url = "https://" + url;
    }
    const mode = this.data[STORAGE_KEY].defaultMode || "compact";

    try {
      const ytId = getYouTubeId(url);
      if (ytId) {
        return await this.buildYouTubeCard(url, ytId, mode);
      }

      // 1. Crawler UA first: bot-protected sites (Amazon, Reddit...) serve
      //    full OG metadata to link-preview crawlers but a challenge shell
      //    to a browser UA coming from a non-browser TLS stack.
      let meta = null;
      const crawlerHtml = await forwardProxy(url, "crawler");
      if (crawlerHtml) {
        meta = extractMeta(crawlerHtml, url);
      }

      // 2. Browser UA retry when metadata is incomplete (a few sites 404
      //    crawler UAs or serve them less).
      if (!meta || !meta.title || (!meta.image && !meta.description)) {
        const browserHtml = await forwardProxy(url, "browser");
        if (browserHtml) {
          meta = mergeMeta(meta, extractMeta(browserHtml, url));
        }
      }

      // 3. oEmbed (noembed.com) for whatever is still missing.
      if (!meta || !meta.title || !meta.image) {
        const oembed = await fetchOEmbed(url);
        if (oembed && !oembed.error && (oembed.title || oembed.thumbnail_url)) {
          meta = mergeMeta(meta, {
            title: oembed.title || "",
            description: oembed.author_name ? `by ${oembed.author_name}` : "",
            image: oembed.thumbnail_url || "",
            favicon: "",
            domain: "",
          });
        }
      }

      if (!meta || !meta.title) {
        showMessage(this.i18n.fetchFailed, 3000, "info");
        meta = mergeMeta(meta, fallbackMeta(url));
        meta.title = meta.title || fallbackMeta(url).title;
      }
      meta = mergeMeta(meta, { title: "", description: "", image: "", favicon: fallbackMeta(url).favicon, domain: fallbackMeta(url).domain });

      return buildCardHTML(meta, url, mode);
    } catch (e) {
      console.error("Card Link error:", e);
      return buildCardHTML(fallbackMeta(url), url, mode);
    }
  }

  async buildYouTubeCard(url, videoId, mode) {
    const thumbnail = `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`;
    let title = "";
    let description = "";

    const oembed = await fetchOEmbed(url);
    if (oembed && !oembed.error) {
      title = oembed.title || "";
      description = oembed.author_name ? `by ${oembed.author_name}` : "";
    }

    if (!title) {
      const html = await forwardProxy(url);
      if (html) {
        const meta = extractMeta(html, url);
        title = meta.title;
        description = meta.description;
      }
    }

    if (!title) title = "YouTube Video";

    return buildCardHTML(
      {
        title,
        description,
        image: thumbnail,
        favicon: "https://www.youtube.com/favicon.ico",
        domain: "youtube.com",
      },
      url,
      mode
    );
  }
};
