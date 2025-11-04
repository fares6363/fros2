// server.js — FINAL MERGED CODE (Gemini Analysis + Drugs API)
import express from "express";
import cors from "cors";
import fetch from "node-fetch";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();

// middlewares
app.use(cors());
app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ extended: true }));

// ---------- Static (الملفات الثابتة) ----------
// يستخدم مجلد 'public' للملفات الثابتة (مثل index.html و drugs.html)
app.use(
  express.static(path.join(__dirname, "public"), {
    setHeaders(res, p) {
      if (p.endsWith("index.html")) res.setHeader("Cache-Control", "no-store");
      else res.setHeader("Cache-Control", "max-age=60");
    },
  })
);
// المسار الرئيسي
app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
// مسار صفحة الأدوية
app.get("/drugs.html", (_req, res) => res.sendFile(path.join(__dirname, "public", "drugs.html")));

// مفاتيح API (لتشغيل Gemini)
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL     = process.env.GEMINI_MODEL || "gemini-2.0-flash";
const GEMINI_API_VER = process.env.GEMINI_API_VERSION || "v1beta";

// فحص حالة السيرفر
app.get("/health", (_req, res) => {
    res.json({ ok: true, hasKey: !!GEMINI_API_KEY, model: GEMINI_MODEL });
});

// ===================== SFDA Proxy =====================
app.get("/api/sa-drug", async (req, res) => {
  try {
    const q = (req.query.q || "").trim();
    if (!q) return res.status(400).json({ ok: false, error: "Missing ?q" });

    const base  = process.env.SFDA_DRUG_API_URL || "";
    const token = process.env.SFDA_TOKEN || "";
    if (!base || !token) {
      return res.status(200).json({ ok: false, error: "SFDA env not set (using fallback)" });
    }

    const sep = base.includes("?") ? "&" : "?";
    const url = `${base}${sep}keyword=${encodeURIComponent(q)}`;

    const r = await fetch(url, {
      headers: { "Accept": "application/json", "Authorization": `Bearer ${token}` }
    });

    if (!r.ok) {
      const txt = await r.text().catch(()=> "");
      return res.status(r.status).json({ ok: false, error: `SFDA ${r.status}`, body: txt });
    }

    const data = await r.json();
    const items = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
    const results = items.map(d => ({
      brand:    d.tradeNameAr || d.tradeNameEn || d.tradeName || null,
      generic:  d.scientificNameAr || d.scientificNameEn || d.scientificName || null,
      strength: d.strength || null,
      form:     d.dosageFormAr || d.dosageFormEn || d.dosageForm || null,
      price:    d.price || d.publicPrice || null,
      regNo:    d.registrationNumber || d.regNo || null,
      barcode:  d.barcode || d.gtin || null,
      company:  d.companyNameAr || d.companyNameEn || d.manufacturer || null
    }));

    res.json({ ok: true, source: "SFDA", results });
  } catch (err) {
    console.error("sfda proxy error:", err);
    res.status(500).json({ ok: false, error: String(err?.message || err) });
  }
});

// ================= openFDA + RxNav fallback =================
app.get("/api/drug", async (req, res) => {
  const name = (req.query.name || "").trim();
  if (!name) return res.status(400).json({ ok: false, error: "Missing ?name" });

  const quoted = name.includes(" ") ? `"${name}"` : name;
  const q = [
    `openfda.brand_name:${quoted}`,
    `openfda.generic_name:${quoted}`,
    `openfda.substance_name:${quoted}`,
    `indications_and_usage:${quoted}`,
    `drug_interactions:${quoted}`
  ].join("+OR+");
  const url = `https://api.fda.gov/drug/label.json?search=${encodeURIComponent(q)}&limit=1`;

  try {
    let data, status;
    for (let i = 0; i < 2; i++) {
      const r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "FROS/1.0" } });
      status = r.status;
      console.log(`[openFDA] ${name} -> ${status} (try ${i + 1})`);
      if (r.ok) { data = await r.json(); break; }
      await new Promise(r => setTimeout(r, 1500));
    }

    if (!data?.results?.[0]) {
      console.warn(`[Fallback] using RxNav for "${name}"`);
      const rx = await fetch(`https://rxnav.nlm.nih.gov/REST/drugs.json?name=${encodeURIComponent(name)}`);
      const rxData = await rx.json();
      if (!rxData?.drugGroup?.conceptGroup) {
        return res.status(404).json({ ok: false, error: "No results from openFDA or RxNav" });
      }
      const groups  = rxData.drugGroup.conceptGroup;
      const drugs   = groups.flatMap(g => g.conceptProperties || []);
      const matches = drugs.map(d => ({ name: d.name, rxcui: d.rxcui }));

      return res.json({
        ok: true, fallback: "RxNav",
        results: [{
          openfda: { brand_name: [name] },
          indications_and_usage: [`مطابقات تقريبية من RxNav (${matches.length}).`],
          drug_interactions: ["لا توجد نشرة مفصلة من RxNav."],
          rxnav_matches: matches
        }]
      });
    }

    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("proxy error:", err);
    res.status(500).json({ ok: false, error: String(err?.message || err) });
  }
});

// ============ Interactions ============
async function lookupRxcui(drugName) {
  const name = drugName.trim();
  let r = await fetch(`https://rxnav.nlm.nih.gov/REST/rxcui.json?name=${encodeURIComponent(name)}&search=1`);
  let j = await r.json();
  let id = j?.idGroup?.rxnormId?.[0];
  if (id) return { name, rxcui: id, match: "exact" };

  r = await fetch(`https://rxnav.nlm.nih.gov/REST/approximateTerm.json?term=${encodeURIComponent(name)}&maxEntries=3`);
  j = await r.json();
  const cand = j?.approximateGroup?.candidate?.[0]?.rxcui;
  if (cand) return { name, rxcui: String(cand), match: "approx" };
  return { name, rxcui: null, match: "none" };
}

app.get("/api/interactions", async (req, res) => {
  try {
    const names = String(req.query.names || "")
      .split(",").map(s => s.trim()).filter(Boolean);
    if (names.length < 2) {
      return res.status(400).json({ ok: false, error: "Provide at least two drug names" });
    }
    const mapped  = await Promise.all(names.map(lookupRxcui));
    const missing = mapped.filter(m => !m.rxcui);
    if (missing.length) {
      return res.status(404).json({ ok: false, error: "Unrecognized drug names", missing });
    }

    const rxcuis = mapped.map(m => m.rxcui).join("+");
    const r = await fetch(`https://rxnav.nlm.nih.gov/REST/interaction/list.json?rxcuis=${rxcuis}`);
    if (!r.ok) {
      const txt = await r.text().catch(()=> "");
      return res.status(r.status).json({ ok: false, error: "RxNav interactions error", body: txt });
    }
    const data = await r.json();

    const out = [];
    const groups = data?.fullInteractionTypeGroup || [];
    for (const g of groups) {
      const types = g?.fullInteractionType || [];
      for (const t of types) {
        const pair = t?.interactionPair || [];
        for (const p of pair) {
          const desc  = p?.description || "";
          const sev   = p?.severity || "unknown";
          const drugs = (p?.interactionConcept || []).map(c => c?.minConceptItem?.name).filter(Boolean);
          if (drugs.length >= 2) out.push({ drugs, severity: sev, description: desc });
        }
      }
    }
    res.json({ ok: true, mapped, interactions: out });
  } catch (err) {
    console.error("ix error:", err);
    res.status(500).json({ ok: false, error: String(err?.message || err) });
  }
});

// ================== /api/analyze (باستخدام Gemini) ==================
app.post("/api/analyze", async (req, res) => {
    try {
        const { text, bmi, vitals, attachments = [] } = req.body || {};
        if (!text) return res.status(400).json({ ok: false, error: "No text provided" });

        // بناء سياق من العلامات الحيوية و BMI
        const ctx = [];
        if (vitals && typeof vitals === "object") {
            const bp = (vitals.sbp || vitals.dbp) ? `BP ${vitals.sbp || "?"}/${vitals.dbp || "?"}` : null;
            const hr = vitals.hr ? `HR ${vitals.hr}` : null;
            const rr = vitals.rr ? `RR ${vitals.rr}` : null;
            const t  = vitals.temp ? `T ${vitals.temp}°C` : null;
            const g  = vitals.glu ? `Glucose ${vitals.glu} mg/dL` : null;
            const p  = vitals.pain ? `Pain ${vitals.pain}/10` : null;
            const line = ["Vital Signs:", bp, hr, rr, t, g, p].filter(Boolean).join(" | ");
            if (line) ctx.push(line);
        }
        if (bmi && (bmi.value || bmi.category)) {
            ctx.push(`BMI ${bmi.value ?? "?"}${bmi.category ? ` (${bmi.category})` : ""}`);
        }
        const contextText = ctx.length ? `\n\nAdditional Context:\n- ${ctx.join("\n- ")}` : "";

        // مخطط JSON للإخراج لـ Gemini
        const schema = `
Return ONLY one valid JSON object:
{
  "differentials":[{
    "name":"string",
    "likelihood":"high|medium|low",
    "why":"string"
  }],
  "rule_out_path":[{
    "hypothesis":"string",
    "evidence_for":["string"],
    "evidence_against":["string"],
    "decision":"keep|exclude"
  }],
  "most_probable":{
    "name":"string",
    "why":"string"
  },
  "nursing_interventions":[{
    "action":"string",
    "rationale":"string",
    "priority":"immediate|soon"
  }],
  "nursing_diagnoses":[{
    "priority":"primary|secondary",
    "label":"string",
    "related_to":["string"],
    "as_evidenced_by":["string"],
    "noc_outcomes":[{
      "code":"string",
      "target":"string",
      "measure":"string"
    }],
    "nic_interventions":[{
      "action":"string",
      "rationale":"string"
    }],
    "evaluation_criteria":["string"],
    "notes":"string"
  }],
  "safety_flags":["string"],
  "missing_critical_data":["string"],
  "patient_education":["string"],
  "follow_up_assessments":["string"],
  "labs_suggested":[{
    "name":"string",
    "why":"string"
  }],
  "disclaimer":"Educational aid only; not medical advice."
}`.trim();

        const prompt = `
You are FROS, a nursing/clinical reasoning assistant.
Analyze the case with RULE-OUT logic. If attachments (ECG/CXR/PDR) exist, use them only as supportive clues.
- Be concise and nursing-aligned (no prescription-only meds).
- Use provided vitals/BMI if present.
- Output exactly ONE valid JSON matching the schema (no extra text).

Case (free text):
${text}
${contextText}

${schema}
`.trim();

        // الأجزاء: النص + المرفقات inline_data (Base64)
        const parts = [{ text: prompt }];
        const safe = Array.isArray(attachments) ? attachments.slice(0, 5) : [];
        for (const f of safe) {
            if (!f?.mime || !f?.data) continue;
            parts.push({ inline_data: { mime_type: f.mime, data: f.data } });
        }

        // طلب Gemini
        const url = `https://generativelanguage.googleapis.com/${GEMINI_API_VER}/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
        const body = { contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json" } };

        const r = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });
        const data = await r.json();

        // تنظيف المخرج كـ JSON
        let outText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
        outText = outText.replace(/^```json/i, "").replace(/^```/i, "").replace(/```$/, "").trim();

        let json;
        try {
            json = JSON.parse(outText);
        } catch {
            const s = outText.indexOf("{"), e = outText.lastIndexOf("}");
            if (s !== -1 && e !== -1 && e > s) json = JSON.parse(outText.slice(s, e + 1));
            else throw new Error("Model did not return valid JSON.");
        }

        res.json({ ok: true, data: json });
    } catch (err) {
        console.error("API error:", err);
        res.status(500).json({ ok: false, error: "AI error", detail: String(err?.message || err) });
    }
});


// ===== 404 fallback =====
app.use((req, res) => {
  res.status(404).json({ ok: false, error: "Not Found", path: req.url });
});

// -------- Run --------
const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log(`✅ FROS running on http://0.0.0.0:${PORT}`));
