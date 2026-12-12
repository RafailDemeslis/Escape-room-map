import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

type Candidate = {
  room_name: string;
  company: string | null;
  category: string | null;
  duration_minutes: number | null;
  address: string | null;
  city: string;
  country: string;
  latitude: number | null;
  longitude: number | null;
  official_website: string | null;
  source_url: string;
  source_title: string | null;
  evidence_note: string | null;
};

const corsHeaders = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
});

function jsonResponse(body: unknown, status: number, origin: string) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

function cleanString(value: unknown, max = 500): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim().replace(/\s+/g, " ");
  return s ? s.slice(0, max) : null;
}

function normalize(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function validHttpsUrl(value: unknown): string | null {
  const raw = cleanString(value, 2000);
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) return null;
    return u.toString();
  } catch {
    return null;
  }
}

function numericOrNull(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function parseCandidates(outputText: string): Candidate[] {
  let text = outputText.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first < 0 || last <= first) throw new Error("The research model did not return a JSON object.");
  const parsed = JSON.parse(text.slice(first, last + 1));
  if (!parsed || !Array.isArray(parsed.rooms)) {
    throw new Error("The research result does not contain a rooms array.");
  }

  return parsed.rooms.slice(0, 10).map((raw: Record<string, unknown>) => {
    const roomName = cleanString(raw.room_name, 250);
    const city = cleanString(raw.city, 120);
    const country = cleanString(raw.country, 120);
    const sourceUrl = validHttpsUrl(raw.source_url);
    const officialWebsite = validHttpsUrl(raw.official_website);
    // The requested MVP requires a verifiable venue/company website.
    if (!roomName || !city || !country || !sourceUrl || !officialWebsite) return null;

    const lat = numericOrNull(raw.latitude, -90, 90);
    const lon = numericOrNull(raw.longitude, -180, 180);
    const duration = numericOrNull(raw.duration_minutes, 1, 600);

    return {
      room_name: roomName,
      company: cleanString(raw.company, 200),
      category: cleanString(raw.category, 120),
      duration_minutes: duration,
      address: cleanString(raw.address, 500),
      city,
      country,
      latitude: lat,
      longitude: lon,
      official_website: officialWebsite,
      source_url: sourceUrl,
      source_title: cleanString(raw.source_title, 300),
      evidence_note: cleanString(raw.evidence_note, 1000),
    } satisfies Candidate;
  }).filter(Boolean) as Candidate[];
}

async function loadExistingRooms(admin: ReturnType<typeof createClient>) {
  const rows: Array<Record<string, unknown>> = [];
  const pageSize = 1000;
  for (let from = 0; from < 20000; from += pageSize) {
    const { data, error } = await admin
      .from("Escape_Rooms")
      .select('id, "Escape room", Company, Address, City, Country, website')
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) throw new Error(`Could not read existing Escape_Rooms: ${error.message}`);
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < pageSize) return rows;
  }
  throw new Error("The room catalogue exceeds the 20,000-row safety limit. Implement server-side duplicate matching before running discovery.");
}

function findDuplicate(candidate: Candidate, existing: Array<Record<string, unknown>>) {
  const name = normalize(candidate.room_name);
  const company = normalize(candidate.company);
  const address = normalize(candidate.address);
  return existing.find((row) => {
    const oldName = normalize(row["Escape room"]);
    if (!name || !oldName) return false;
    if (name !== oldName) return false;

    const oldCompany = normalize(row.Company);
    const oldAddress = normalize(row.Address);
    const sameCity = normalize(candidate.city) === normalize(row.City);
    const sameCountry = normalize(candidate.country) === normalize(row.Country);
    const sameLocation = sameCity && sameCountry;

    // Same room name at the same company and same city/country is a likely duplicate.
    // A chain can reuse room names in different cities, so do not block those.
    if (company && oldCompany && company === oldCompany) {
      return sameLocation || Boolean(address && oldAddress && address === oldAddress);
    }

    // If company names differ or are missing, require a strong location match too.
    return Boolean(address && oldAddress && address === oldAddress && sameCountry);
  }) ?? null;
}

Deno.serve(async (req: Request) => {
  const configuredOrigins = (Deno.env.get("ALLOWED_ORIGINS") ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean);

  const requestOrigin = req.headers.get("origin") ?? "";
  const originAllowed = configuredOrigins.includes(requestOrigin);
  const corsOrigin = originAllowed ? requestOrigin : (configuredOrigins[0] ?? "null");

  if (req.method === "OPTIONS") {
    if (!originAllowed) return new Response("Origin not allowed", { status: 403 });
    return new Response("ok", { headers: corsHeaders(corsOrigin) });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, corsOrigin);
  }
  if (!originAllowed) {
    return jsonResponse({ error: "Origin not allowed" }, 403, corsOrigin);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const openAiKey = Deno.env.get("OPENAI_API_KEY");
    const openAiModel = Deno.env.get("OPENAI_MODEL");

    if (!supabaseUrl || !anonKey || !serviceRoleKey || !openAiKey || !openAiModel) {
      throw new Error("Missing required server secrets. Configure Supabase and OpenAI secrets before deploying.");
    }

    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token || token === authHeader) {
      return jsonResponse({ error: "A valid admin session is required." }, 401, corsOrigin);
    }

    const authClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await authClient.auth.getUser(token);
    const user = userData?.user;
    if (userError || !user) {
      return jsonResponse({ error: "Invalid or expired session." }, 401, corsOrigin);
    }

    // Admin authorization must be assigned through a trusted server/admin process.
    if (user.app_metadata?.role !== "admin") {
      return jsonResponse({ error: "Admin role required." }, 403, corsOrigin);
    }

    const body = await req.json().catch(() => ({}));
    const country = cleanString(body.country, 100);
    const city = cleanString(body.city, 100);
    if (!country || !city) {
      return jsonResponse({ error: "Provide both country and city." }, 400, corsOrigin);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: job, error: jobError } = await admin
      .from("agent_jobs")
      .insert({
        job_type: "discovery",
        status: "running",
        country,
        city,
        search_query: `Escape rooms in ${city}, ${country}`,
        started_at: new Date().toISOString(),
        parameters: { requested_by: user.id, max_results: 10 },
      })
      .select("id")
      .single();

    if (jobError || !job) throw new Error(`Could not create discovery job: ${jobError?.message ?? "unknown error"}`);

    try {
      const researchPrompt = `
You are researching real, currently operating escape-room venues in Europe.
Find up to 10 distinct escape rooms located in ${city}, ${country}.

Return ONLY one valid JSON object, no markdown and no commentary, with this shape:
{
  "rooms": [
    {
      "room_name": "exact public room name",
      "company": "venue/company name or null",
      "category": "genre/category or null",
      "duration_minutes": 60,
      "address": "full street address or null",
      "city": "${city}",
      "country": "${country}",
      "latitude": 0.0,
      "longitude": 0.0,
      "official_website": "https://... or null",
      "source_url": "https://... supporting this specific room or venue",
      "source_title": "page title or null",
      "evidence_note": "brief note describing what the source verifies"
    }
  ]
}

Rules:
- Prefer the company's own official website and room pages.
- A booking platform or directory may be a supporting source, but do not label it as the official website.
- Do not invent rooms, company names, categories, durations, addresses, coordinates, or URLs.
- If a field cannot be verified, return null. Coordinates must be real coordinates for the venue, not city-centre estimates.
- Return duration in minutes as a number.
- Exclude permanently closed venues and rooms where possible; if operating status is uncertain, do not include.
- Avoid duplicate room names from the same company.
- Only include a candidate when source_url is a real HTTPS page that supports the venue/room.
- Do not return broad attractions, VR arcades, board-game cafés, or haunted houses unless they operate actual escape rooms.
`;

      const openAiResponse = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${openAiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: openAiModel,
          tools: [{ type: "web_search" }],
          tool_choice: "required",
          max_tool_calls: 6,
          input: researchPrompt,
        }),
      });

      if (!openAiResponse.ok) {
        const errorText = await openAiResponse.text();
        throw new Error(`OpenAI research request failed (${openAiResponse.status}): ${errorText.slice(0, 1000)}`);
      }

      const openAiData = await openAiResponse.json();
      const outputText = typeof openAiData.output_text === "string"
        ? openAiData.output_text
        : (openAiData.output ?? [])
            .filter((item: any) => item.type === "message")
            .flatMap((item: any) => item.content ?? [])
            .filter((part: any) => part.type === "output_text")
            .map((part: any) => part.text)
            .join("\n");

      const candidates = parseCandidates(outputText);
      const existing = await loadExistingRooms(admin);

      let inserted = 0;
      let duplicates = 0;
      let invalidOrSkipped = 0;

      for (const candidate of candidates) {
        if (findDuplicate(candidate, existing)) {
          duplicates++;
          continue;
        }

        // If only one coordinate is available, discard both to avoid partial pins.
        const lat = candidate.latitude;
        const lon = candidate.longitude;
        const hasCoordinates = lat !== null && lon !== null;

        const roomInsert = {
          "Escape room": candidate.room_name,
          Company: candidate.company,
          Category: candidate.category,
          Duration: candidate.duration_minutes,
          Address: candidate.address,
          Lat: hasCoordinates ? lat : null,
          Lon: hasCoordinates ? lon : null,
          City: candidate.city,
          Country: candidate.country,
          website: candidate.official_website,
          Status: "pending",
          Operational: "No",
        };

        const { data: newRoom, error: insertError } = await admin
          .from("Escape_Rooms")
          .insert(roomInsert)
          .select('id, "Escape room", Company, Status')
          .single();

        if (insertError || !newRoom) {
          invalidOrSkipped++;
          continue;
        }

        const sourceRows = [{
          escape_room_id: newRoom.id,
          job_id: job.id,
          source_type: candidate.official_website ? "official_website" : "other",
          source_url: candidate.source_url,
          source_title: candidate.source_title,
          is_official: Boolean(candidate.official_website && new URL(candidate.source_url).hostname === new URL(candidate.official_website).hostname),
          is_primary: true,
          checked_at: new Date().toISOString(),
          evidence: {
            note: candidate.evidence_note,
            company_website: candidate.official_website,
            discovery_model: openAiModel,
          },
        }];

        const { error: sourceError } = await admin.from("agent_sources").insert(sourceRows);
        if (sourceError) {
          invalidOrSkipped++;
        }

        existing.push({
          id: newRoom.id,
          "Escape room": candidate.room_name,
          Company: candidate.company,
          Address: candidate.address,
        });
        inserted++;
      }

      await admin.from("agent_jobs").update({
        status: "completed",
        finished_at: new Date().toISOString(),
        rooms_discovered: candidates.length,
        rooms_inserted: inserted,
        duplicates_skipped: duplicates,
        errors_count: invalidOrSkipped,
        result_summary: {
          inserted,
          duplicates_skipped: duplicates,
          errors_or_skipped: invalidOrSkipped,
          candidate_count: candidates.length,
        },
      }).eq("id", job.id);

      return jsonResponse({
        success: true,
        job_id: job.id,
        city,
        country,
        discovered: candidates.length,
        inserted_pending: inserted,
        duplicates_skipped: duplicates,
        errors_or_skipped: invalidOrSkipped,
        note: "New Agent records are inserted into Escape_Rooms with Status=pending and Operational=No.",
      }, 200, corsOrigin);
    } catch (jobRunError) {
      const message = jobRunError instanceof Error ? jobRunError.message : String(jobRunError);
      await admin.from("agent_jobs").update({
        status: "failed",
        finished_at: new Date().toISOString(),
        error_message: message.slice(0, 2000),
      }).eq("id", job.id);
      throw jobRunError;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("run-discovery error:", message);
    return jsonResponse({ error: message }, 500, corsOrigin);
  }
});
