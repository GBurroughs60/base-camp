"use server";

import { createClient } from "@/lib/supabase/server";
import { sendApprovalEmail } from "@/lib/approvalEmail";
import { FALLBACK_NOTIFY_EMAIL } from "@/lib/constants";

export type TableName =
  | "contacts"
  | "companies"
  | "events"
  | "plays"
  | "artists"
  | "candidates";

// Whitelist of columns each table allows editing/creating through the
// generic inline-edit and quick-create UI. This is the single source of
// truth that keeps client-driven writes from touching columns we don't
// want exposed this way (raw_import, created_at, id, etc).
const EDITABLE_FIELDS: Record<TableName, Set<string>> = {
  contacts: new Set(["full_name", "email", "phone", "title", "notes", "company_id"]),
  companies: new Set([
    "name",
    "type",
    "city",
    "state",
    "country",
    "phone",
    "email",
    "website",
    "notes",
    "capacity",
    "address",
    "age_limit",
    "is_indoor",
    "is_outdoor",
    "archived",
    "disqualified_reason",
  ]),
  events: new Set([
    "name",
    "city",
    "state",
    "country",
    "website",
    "is_public",
    "venue_id",
    "primary_contact_id",
    "notes",
    "typical_performance_days",
    "submission_notes",
    "archived",
    "disqualified_reason",
    // genre_tags deliberately NOT here -- it's a text[], not a scalar
    // value updateField/updateFields can set, so it goes through its own
    // dedicated action (updateEventGenreTags, eventGenre.ts) instead, same
    // split as plays.settlement_expenses/ticket_price_tiers. research_log
    // deliberately NOT here either -- it's the Discovery/Refresh changelog,
    // not something a person free-edits (see the add_structured_event_
    // fields_and_outreach_user migration's column comment).
  ]),
  plays: new Set([
    "show_date",
    "venue_name",
    "city",
    "state",
    "set_type",
    "attendance",
    "tickets_sold",
    "ticket_price",
    "gross_revenue",
    "gross_merch_sales",
    "band_percentage",
    "guarantee_amount",
    "amount_due_to_agency",
    "management_commission_pct",
    "management_commission_amount",
    "booking_agent_commission_pct",
    "booking_agent_commission_amount",
    "deal_terms",
    "bill_position",
    "other_artists_on_bill",
    "capacity",
    "age_limit",
    "contract_status",
    "contract_due_date",
    "deposit_status",
    "deposit_amount",
    "deposit_due_date",
    "deposit_instructions",
    "final_payment_received",
    "notes",
    "venue_id",
    "event_id",
    "primary_contact_id",
    "artist_id",
    "status",
    "address",
    "show_type",
    "production_contact_name",
    "production_contact_info",
    "production_provided",
    "food_provided",
    "drinks_provided",
    "hotel_provided",
    "travel_provided",
    "governing_law_state",
    "show_time",
    "show_length",
    "load_in",
    "soundcheck_time",
    "doors_time",
    "curfew",
    "radius_clause",
    // Settlement report (docs/operations-accounting-plan.md section 4).
    // settlement_expenses is deliberately NOT here -- it's a jsonb array,
    // gated through EXPENSE_FIELDS/updateExpenseField instead, same split
    // as ticket_price_tiers/actual_ticket_tiers vs. the scalar fields
    // above. settlement_token/settlement_email_sent_at/
    // settlement_submitted_at are also deliberately not here -- those are
    // set by server-side logic (the future /settle/[token] form and cron
    // hook), never by a person editing a field in the UI.
    "walkout_amount",
    "weather_summary",
    "other_events_in_town",
    "promoter_notes",
    "would_play_again",
    // Internal commission attribution (docs/operations-accounting-plan.md
    // section 11) -- who at Ridge gets credit for this booking, never the
    // artist's own external representation (that's contact_artists'
    // "agent" role, a different concept entirely -- see that section).
    "booking_agent_user_id",
  ]),
  artists: new Set([
    "name",
    "status",
    "notes",
    "website",
    "photo_url",
    "ridge_manages",
    "ridge_books",
    "management_commission_pct",
    "booking_agent_commission_pct",
    "archived",
    "signatory_contact_id",
    "legal_entity_name",
  ]),
  // Candidates are never created through this generic system -- only the
  // weekly scan cron inserts rows (service-role, bypassing this whitelist
  // entirely) -- but existing fields are editable here so the review page
  // can correct a wrong guess before importing, and so the review actions
  // (candidates.ts) can flip status/contact_id once a candidate is
  // resolved.
  candidates: new Set([
    "inferred_name",
    "inferred_phone",
    "inferred_company_name",
    "matched_company_id",
    "inferred_event_name",
    "matched_event_id",
    "status",
    "contact_id",
  ]),
};

const REQUIRED_ON_CREATE: Record<TableName, string[]> = {
  contacts: ["full_name"],
  // Website drives the weekly scan's domain-based candidate matching (see
  // scan-contacts/route.ts) -- a venue/company created without one is
  // simply invisible to that matching, so it's required at creation
  // rather than left to be filled in "eventually." Enforced here (not
  // just in the two quick-create forms) so it can never be bypassed by a
  // future caller of createRecord.
  companies: ["name", "website"],
  events: ["name"],
  plays: [],
  artists: ["name"],
  // Never created through createRecord -- see the comment on
  // EDITABLE_FIELDS.candidates above.
  candidates: [],
};

export type DeleteBlocker = { label: string; href: string };

type ActionResult<T = undefined> =
  | { ok: true; data: T }
  | { ok: false; error: string; blockers?: DeleteBlocker[] };

// Maps a unique-index name to a message a user can actually act on. Without
// this, a collision (e.g. entering an email or website already on another
// record) surfaces Postgres's raw "duplicate key value violates unique
// constraint \"contacts_email_unique_ci\"" -- technically correct, not
// helpful. Add an entry here whenever a new unique index is introduced on a
// user-editable column.
const UNIQUE_CONSTRAINT_MESSAGES: Record<string, string> = {
  contacts_email_unique_ci: "Another contact already has this email address.",
  companies_website_unique_ci: "Another company already has this website.",
};

function friendlyDbError(error: { code?: string; message: string }): string {
  if (error.code === "23505") {
    for (const [constraint, message] of Object.entries(UNIQUE_CONSTRAINT_MESSAGES)) {
      if (error.message.includes(constraint)) return message;
    }
    return "This value is already in use by another record.";
  }
  return error.message;
}

export async function updateField(
  table: TableName,
  id: string,
  field: string,
  value: string | number | boolean | null
): Promise<ActionResult> {
  if (!EDITABLE_FIELDS[table]?.has(field)) {
    return { ok: false, error: `"${field}" is not editable on ${table}` };
  }
  const supabase = await createClient();
  const { error } = await supabase
    .from(table)
    .update({ [field]: value === "" ? null : value })
    .eq("id", id);

  if (error) return { ok: false, error: friendlyDbError(error) };

  // The one place every play status change flows through -- board
  // drag-and-drop and the detail-page dropdown both call this. Firing the
  // notification here, rather than duplicating the check at each call
  // site, is what keeps it from being missed on either path.
  //
  // Fires on Pending Management Approval, not Contract Sent -- that's the
  // moment the agent has already signed off and the offer is handed to
  // management/the artist for their approval, which is exactly who this
  // email needs to reach and why.
  if (table === "plays" && field === "status" && value === "pending_approval") {
    await sendApprovalEmailIfNeeded(id).catch((err) => {
      console.error("Approval email step failed:", err);
    });
  }

  return { ok: true, data: undefined };
}

// Sends the "please review and approve" notification at most once per play
// -- guarded by approval_email_sent_at rather than by the play's prior
// status, since status can be changed freely (board drag, dropdown) and
// re-entering Pending Management Approval later shouldn't re-notify.
// Failures here are logged, never thrown -- the status change this runs
// after has already committed and must not appear to fail just because the
// email didn't go out.
async function sendApprovalEmailIfNeeded(playId: string): Promise<void> {
  const supabase = await createClient();

  const { data: play } = await supabase
    .from("plays")
    .select(
      `id, show_date, guarantee_amount, deal_terms, capacity, venue_name, city, state,
       approval_email_sent_at, artist_id,
       artists(id, name),
       venue:companies!plays_venue_id_fkey(id, name, city, state)`
    )
    .eq("id", playId)
    .maybeSingle();

  if (!play || play.approval_email_sent_at) return;

  const artist = play.artists as unknown as { id: string; name: string } | null;
  if (!artist) return;

  const [{ data: teamRows }, { data: agentRows }] = await Promise.all([
    supabase
      .from("contact_artists")
      .select("contacts(full_name, email)")
      .eq("artist_id", artist.id)
      .in("role", ["manager", "artist"]),
    // Booking agent is cc'd, not a primary recipient -- they already know
    // about the offer (they're the ones who submitted it for approval in
    // the first place), but they should see the thread go out.
    supabase
      .from("contact_artists")
      .select("contacts(full_name, email)")
      .eq("artist_id", artist.id)
      .eq("role", "agent"),
  ]);

  const teamRecipients = (teamRows ?? [])
    .map((row) => row.contacts as unknown as { full_name: string; email: string | null } | null)
    .filter((c): c is { full_name: string; email: string } => !!c?.email);

  const ccRecipients = (agentRows ?? [])
    .map((row) => row.contacts as unknown as { full_name: string; email: string | null } | null)
    .filter((c): c is { full_name: string; email: string } => !!c?.email);

  // No manager/artist contact on file (or none with an email) -- fall back
  // to Greg directly rather than silently marking this "sent" and notifying
  // nobody. An approval request must never just sit there unnoticed because
  // an artist profile is missing a contact; this mirrors the same fallback
  // used on the new-offer notification in offerIntake.ts.
  const usingFallback = teamRecipients.length === 0;
  const recipients = usingFallback
    ? [{ full_name: "Greg Burroughs", email: FALLBACK_NOTIFY_EMAIL }]
    : teamRecipients;

  const venue = play.venue as unknown as
    | { id: string; name: string; city: string | null; state: string | null }
    | null;
  const venueLabel = venue?.name ?? play.venue_name ?? "Venue TBD";
  const location =
    [venue?.city ?? play.city, venue?.state ?? play.state].filter(Boolean).join(", ") || null;

  // Minted once per play, right before the email that carries it -- this
  // is the credential the public /approve/[token] page trusts, so it's
  // generated server-side (never derived from anything the client sends)
  // and stored alongside approval_email_sent_at in the same write below.
  const approvalToken = crypto.randomUUID();

  await sendApprovalEmail({
    to: recipients.map((r) => r.email),
    cc: ccRecipients.map((r) => r.email),
    artistName: artist.name,
    venueLabel,
    location,
    showDate: play.show_date,
    guaranteeAmount: play.guarantee_amount,
    dealTerms: play.deal_terms,
    capacity: play.capacity,
    approveUrl: `https://base-camp-lovat.vercel.app/approve/${approvalToken}`,
    fallbackNote: usingFallback
      ? `No manager or artist contact is on file for ${artist.name} -- add one on the artist's profile so future approval requests route directly to the right person instead of you. You can still approve or decline below in the meantime.`
      : undefined,
  });

  await supabase
    .from("plays")
    .update({
      approval_email_sent_at: new Date().toISOString(),
      approval_token: approvalToken,
    })
    .eq("id", playId);
}

// Multi-column sibling of updateField -- used where two DB columns are
// edited together as one logical value (e.g. city + state as "location")
// and need to commit in a single write rather than two separate ones.
export async function updateFields(
  table: TableName,
  id: string,
  fields: Record<string, string | number | boolean | null>
): Promise<ActionResult> {
  const data: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(fields)) {
    if (!EDITABLE_FIELDS[table]?.has(field)) {
      return { ok: false, error: `"${field}" is not editable on ${table}` };
    }
    data[field] = value === "" ? null : value;
  }

  const supabase = await createClient();
  const { error } = await supabase.from(table).update(data).eq("id", id);

  if (error) return { ok: false, error: friendlyDbError(error) };
  return { ok: true, data: undefined };
}

// Ticket-tier columns (plays.ticket_price_tiers, plays.actual_ticket_tiers)
// are jsonb arrays, not the string|number|boolean|null value updateField/
// updateFields accept -- kept as their own small whitelist and action
// rather than widening those two, so nothing can accidentally hand a raw
// array to a scalar field by mistake. Rows are shaped by TicketTierField
// client-side (draftsToSavedPriceTiers/draftsToSavedActualTiers in
// ticketTiers.ts) before this is ever called, but validated again here
// since a server action is a public entry point regardless of what the UI
// currently sends.
const TIER_FIELDS: Record<TableName, Set<string>> = {
  contacts: new Set(),
  companies: new Set(),
  events: new Set(),
  plays: new Set(["ticket_price_tiers", "actual_ticket_tiers"]),
  artists: new Set(),
  candidates: new Set(),
};

export type TierRow = { label: string; price: number; quantity?: number };

export async function updateTierField(
  table: TableName,
  id: string,
  field: string,
  tiers: TierRow[]
): Promise<ActionResult> {
  if (!TIER_FIELDS[table]?.has(field)) {
    return { ok: false, error: `"${field}" is not a tier field on ${table}` };
  }
  if (
    !Array.isArray(tiers) ||
    tiers.some(
      (t) =>
        typeof t?.label !== "string" ||
        typeof t?.price !== "number" ||
        !Number.isFinite(t.price) ||
        (t.quantity !== undefined && (typeof t.quantity !== "number" || !Number.isFinite(t.quantity)))
    )
  ) {
    return { ok: false, error: "Invalid tier data." };
  }

  const supabase = await createClient();
  const { error } = await supabase.from(table).update({ [field]: tiers }).eq("id", id);
  if (error) return { ok: false, error: friendlyDbError(error) };
  return { ok: true, data: undefined };
}

// Sibling of TIER_FIELDS/updateTierField for the post-show Expenses tracker
// (plays.settlement_expenses -- docs/operations-accounting-plan.md section
// 4). Kept as its own whitelist/row shape/action rather than generalizing
// updateTierField, since the row shape and required field genuinely differ
// (label/amount/note here vs. label/price/quantity there) -- same reasoning
// TierRow itself isn't shared with anything else.
const EXPENSE_FIELDS: Record<TableName, Set<string>> = {
  contacts: new Set(),
  companies: new Set(),
  events: new Set(),
  plays: new Set(["settlement_expenses"]),
  artists: new Set(),
  candidates: new Set(),
};

export type ExpenseRow = { label: string; amount: number; note: string };

export async function updateExpenseField(
  table: TableName,
  id: string,
  field: string,
  expenses: ExpenseRow[]
): Promise<ActionResult> {
  if (!EXPENSE_FIELDS[table]?.has(field)) {
    return { ok: false, error: `"${field}" is not an expense field on ${table}` };
  }
  if (
    !Array.isArray(expenses) ||
    expenses.some(
      (e) =>
        typeof e?.label !== "string" ||
        typeof e?.amount !== "number" ||
        !Number.isFinite(e.amount) ||
        typeof e?.note !== "string"
    )
  ) {
    return { ok: false, error: "Invalid expense data." };
  }

  const supabase = await createClient();
  const { error } = await supabase.from(table).update({ [field]: expenses }).eq("id", id);
  if (error) return { ok: false, error: friendlyDbError(error) };
  return { ok: true, data: undefined };
}

function pickAllowed(table: TableName, data: Record<string, unknown>) {
  const allowed = EDITABLE_FIELDS[table];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (allowed.has(k)) out[k] = v === "" ? null : v;
  }
  return out;
}

export async function createRecord(
  table: TableName,
  rawData: Record<string, unknown>
): Promise<ActionResult<{ id: string }>> {
  const supabase = await createClient();
  const data = pickAllowed(table, rawData);

  for (const field of REQUIRED_ON_CREATE[table]) {
    // Companies' website requirement has one deliberate, explicit escape
    // hatch: a private venue/one-off location genuinely has none, and both
    // quick-create UIs (RelationSearchPicker's "No website" checkbox,
    // NewPlayModal's private-show venue slot) let the admin say so. That
    // intent has to travel with the call since it isn't a real companies
    // column -- rawData (pre pickAllowed) carries it as `no_website: true`
    // and it's never written to the row. Any other caller that doesn't
    // pass it still gets the required-field enforcement untouched.
    if (table === "companies" && field === "website" && rawData.no_website === true) {
      continue;
    }
    const v = data[field];
    if (v === undefined || v === null || (typeof v === "string" && !v.trim())) {
      return { ok: false, error: `${field.replace("_", " ")} is required` };
    }
  }

  if (table === "companies" && !data.type) {
    data.type = "venue";
  }

  if (table === "plays") {
    if (!data.venue_id && !data.event_id) {
      return { ok: false, error: "A venue or event is required" };
    }
    if (!data.artist_id) {
      // Only auto-fill when there's exactly one active artist to choose
      // from -- unambiguous. Now that the roster has grown past one,
      // silently picking "first alphabetically" would misattribute the
      // play to the wrong artist without anyone noticing, so an ambiguous
      // case is left unset and falls through to the NOT NULL constraint
      // instead. The New Play modal always sends an explicit artist_id for
      // exactly this reason; this is just a backstop for any other caller
      // (e.g. a future public offer form). Archived artists are excluded
      // so an old, hidden artist never gets silently picked up either way.
      const { data: activeArtists } = await supabase
        .from("artists")
        .select("id")
        .eq("archived", false)
        .order("name")
        .limit(2);
      if (activeArtists?.length === 1) data.artist_id = activeArtists[0].id;
    }

    if (data.artist_id) {
      // Prefill commission %s from the artist's standard splits so a new
      // play doesn't start blank -- still fully editable per-show after,
      // same as every other field here.
      const { data: artist } = await supabase
        .from("artists")
        .select("management_commission_pct, booking_agent_commission_pct")
        .eq("id", data.artist_id as string)
        .maybeSingle();
      if (
        artist?.management_commission_pct != null &&
        data.management_commission_pct === undefined
      ) {
        data.management_commission_pct = artist.management_commission_pct;
      }
      if (
        artist?.booking_agent_commission_pct != null &&
        data.booking_agent_commission_pct === undefined
      ) {
        data.booking_agent_commission_pct = artist.booking_agent_commission_pct;
      }

      // Pre-fill the internal booking-agent attribution (section 11) from
      // the artist's existing "Booking Agent" team-role contact -- per
      // Greg (2026-11-10), reuse that rather than adding a new
      // artists.default_booking_agent_user_id column. Matched by name,
      // not email: resolving a contact to a real Base Camp account would
      // otherwise need the Admin API (service-role, auth.admin.*), and
      // this project deliberately keeps that to a short, named list (see
      // serviceRole.ts's header comment) -- not worth expanding for a
      // convenience pre-fill. A name match is good enough for that: it's
      // always still a fully editable per-play field after, same as the
      // commission %s above, so a miss here just means Greg sets it by
      // hand, not a wrong charge.
      if (data.booking_agent_user_id === undefined) {
        const { data: agentContact } = await supabase
          .from("contact_artists")
          .select("contacts(full_name)")
          .eq("artist_id", data.artist_id as string)
          .eq("role", "agent")
          .limit(1)
          .maybeSingle();
        const agentName = (
          agentContact?.contacts as unknown as { full_name: string } | null
        )?.full_name?.trim();
        if (agentName) {
          const { data: matchedProfile } = await supabase
            .from("user_profiles")
            .select("id")
            .ilike("display_name", agentName)
            .maybeSingle();
          if (matchedProfile?.id) {
            data.booking_agent_user_id = matchedProfile.id;
          }
        }
      }
    }
  }

  const { data: inserted, error } = await supabase
    .from(table)
    .insert(data)
    .select("id")
    .single();

  if (error) return { ok: false, error: friendlyDbError(error) };
  return { ok: true, data: { id: inserted.id as string } };
}

// Looks up the actual rows blocking a delete, so the confirm dialog can
// link straight to what needs to be unlinked/deleted first instead of just
// saying "something's still linked" -- named for the same NO ACTION
// foreign keys that make the delete fail in the first place: a venue is
// blocked by any event or play still pointing at it, an event by any play
// still pointing at it, a contact by any event still naming them as the
// primary contact. Plays have no such blockers (nothing but the
// contact_plays join table references them, and that cascades on its
// own), so they're not listed here. Capped at 5 named links per source
// plus a "+N more" note -- enough to unblock the common case without the
// dialog turning into a second list page.
async function findDeleteBlockers(
  supabase: Awaited<ReturnType<typeof createClient>>,
  table: TableName,
  id: string
): Promise<DeleteBlocker[]> {
  const LIMIT = 5;
  const blockers: DeleteBlocker[] = [];

  function playLabel(p: { id: string; show_date: string | null; artists: unknown }) {
    const artist = p.artists as unknown as { name: string } | null;
    return [artist?.name, p.show_date].filter(Boolean).join(" — ") || "Play";
  }

  if (table === "companies") {
    const [eventsRes, eventsCount, playsRes, playsCount] = await Promise.all([
      supabase.from("events").select("id, name").eq("venue_id", id).limit(LIMIT),
      supabase
        .from("events")
        .select("id", { count: "exact", head: true })
        .eq("venue_id", id),
      supabase
        .from("plays")
        .select("id, show_date, artists(name)")
        .eq("venue_id", id)
        .limit(LIMIT),
      supabase.from("plays").select("id", { count: "exact", head: true }).eq("venue_id", id),
    ]);
    for (const e of eventsRes.data ?? []) {
      blockers.push({ label: `Event: ${e.name}`, href: `/events/${e.id}` });
    }
    const extraEvents = (eventsCount.count ?? 0) - (eventsRes.data?.length ?? 0);
    if (extraEvents > 0) blockers.push({ label: `+${extraEvents} more event(s)`, href: "" });

    for (const p of playsRes.data ?? []) {
      blockers.push({ label: `Play: ${playLabel(p)}`, href: `/plays/${p.id}` });
    }
    const extraPlays = (playsCount.count ?? 0) - (playsRes.data?.length ?? 0);
    if (extraPlays > 0) blockers.push({ label: `+${extraPlays} more play(s)`, href: "" });
  }

  if (table === "events") {
    const [playsRes, playsCount] = await Promise.all([
      supabase
        .from("plays")
        .select("id, show_date, artists(name)")
        .eq("event_id", id)
        .limit(LIMIT),
      supabase.from("plays").select("id", { count: "exact", head: true }).eq("event_id", id),
    ]);
    for (const p of playsRes.data ?? []) {
      blockers.push({ label: `Play: ${playLabel(p)}`, href: `/plays/${p.id}` });
    }
    const extraPlays = (playsCount.count ?? 0) - (playsRes.data?.length ?? 0);
    if (extraPlays > 0) blockers.push({ label: `+${extraPlays} more play(s)`, href: "" });
  }

  if (table === "contacts") {
    const [eventsRes, eventsCount] = await Promise.all([
      supabase.from("events").select("id, name").eq("primary_contact_id", id).limit(LIMIT),
      supabase
        .from("events")
        .select("id", { count: "exact", head: true })
        .eq("primary_contact_id", id),
    ]);
    for (const e of eventsRes.data ?? []) {
      blockers.push({ label: `Event: ${e.name}`, href: `/events/${e.id}` });
    }
    const extraEvents = (eventsCount.count ?? 0) - (eventsRes.data?.length ?? 0);
    if (extraEvents > 0) blockers.push({ label: `+${extraEvents} more event(s)`, href: "" });
  }

  return blockers;
}

// Hard-deletes a top-level record. Join-table rows (contact_venues,
// contact_events, contact_plays, contact_artists) cascade automatically,
// as does an artist's plays -- callers that delete an artist should warn
// about that blast radius up front (see DeleteRecordButton's
// cascadeWarning prop) since there's no undo once this runs. A handful of
// other foreign keys (a company still set as an event/play's venue, an
// event still linked to a play) are NO ACTION rather than cascading, so
// Postgres blocks those deletes outright -- surfaced here as a plain-
// language message with links to what's blocking it, via
// findDeleteBlockers above, instead of a raw constraint-violation error.
export async function deleteRecord(table: TableName, id: string): Promise<ActionResult> {
  const supabase = await createClient();
  const { error } = await supabase.from(table).delete().eq("id", id);

  if (error) {
    if (error.code === "23503") {
      const blockers = await findDeleteBlockers(supabase, table, id);
      return {
        ok: false,
        error: blockers.length
          ? "This record is still linked to the following — remove or reassign these first:"
          : "This record is still linked to other records and can't be deleted until those links are removed or reassigned.",
        blockers,
      };
    }
    return { ok: false, error: error.message };
  }
  return { ok: true, data: undefined };
}

export type GlobalSearchGroup = {
  table: TableName;
  label: string;
  results: { id: string; label: string; sublabel: string | null; href: string }[];
};

// Site-wide search from the Dashboard. Scoped to structured fields only --
// notes/free-text/deal-terms fields are excluded so results stay precise
// (matching only real names, locations, contact info, and statuses) rather
// than surfacing noisy substring hits buried in long-form notes.
export async function globalSearch(query: string): Promise<GlobalSearchGroup[]> {
  const q = query.trim();
  if (!q) return [];
  const supabase = await createClient();
  const esc = q.replace(/[%,]/g, "");
  if (!esc) return [];

  const [contactsRes, companiesRes, eventsRes, playsRes] = await Promise.all([
    supabase
      .from("contacts")
      .select("id, full_name, email, phone, title")
      .or(
        `full_name.ilike.%${esc}%,email.ilike.%${esc}%,phone.ilike.%${esc}%,title.ilike.%${esc}%`
      )
      .order("full_name")
      .limit(6),
    supabase
      .from("companies")
      .select("id, name, type, city, state, phone, website")
      .or(
        `name.ilike.%${esc}%,city.ilike.%${esc}%,state.ilike.%${esc}%,phone.ilike.%${esc}%,website.ilike.%${esc}%`
      )
      .order("name")
      .limit(6),
    supabase
      .from("events")
      .select("id, name, city, state")
      .or(`name.ilike.%${esc}%,city.ilike.%${esc}%,state.ilike.%${esc}%`)
      .order("name")
      .limit(6),
    supabase
      .from("plays")
      .select(
        "id, show_date, venue_name, city, state, set_type, contract_status, deposit_status, artists(name)"
      )
      .or(
        `venue_name.ilike.%${esc}%,city.ilike.%${esc}%,state.ilike.%${esc}%,set_type.ilike.%${esc}%,contract_status.ilike.%${esc}%,deposit_status.ilike.%${esc}%`
      )
      .order("show_date", { ascending: false })
      .limit(6),
  ]);

  const groups: GlobalSearchGroup[] = [];

  if (contactsRes.data?.length) {
    groups.push({
      table: "contacts",
      label: "Contacts",
      results: contactsRes.data.map((c) => ({
        id: c.id,
        label: c.full_name,
        sublabel: c.title || c.email || c.phone || null,
        href: `/contacts/${c.id}`,
      })),
    });
  }

  if (companiesRes.data?.length) {
    groups.push({
      table: "companies",
      label: "Venues & Companies",
      results: companiesRes.data.map((c) => ({
        id: c.id,
        label: c.name,
        sublabel: [c.city, c.state].filter(Boolean).join(", ") || null,
        href: `/companies/${c.id}`,
      })),
    });
  }

  if (eventsRes.data?.length) {
    groups.push({
      table: "events",
      label: "Events",
      results: eventsRes.data.map((e) => ({
        id: e.id,
        label: e.name,
        sublabel: [e.city, e.state].filter(Boolean).join(", ") || null,
        href: `/events/${e.id}`,
      })),
    });
  }

  if (playsRes.data?.length) {
    groups.push({
      table: "plays",
      label: "Plays",
      results: playsRes.data.map((p) => {
        const artist = p.artists as unknown as { name: string } | null;
        return {
          id: p.id,
          label: [artist?.name, p.venue_name].filter(Boolean).join(" @ ") || "Play",
          sublabel:
            [p.show_date, [p.city, p.state].filter(Boolean).join(", ")]
              .filter(Boolean)
              .join(" · ") || null,
          href: `/plays/${p.id}`,
        };
      }),
    });
  }

  return groups;
}

// Additive contact <-> venue/event/play associations (contact_venues /
// contact_events / contact_plays join tables). Separate from a contact's
// primary company_id, or the venue/event/play they're primary_contact_id
// (or company_id, for venues) on -- a contact can be tied to any number of
// additional records without disturbing whichever one is "primary".
export type AssociationKind = "venue" | "event" | "play";

const ASSOCIATION_TABLE: Record<AssociationKind, string> = {
  venue: "contact_venues",
  event: "contact_events",
  play: "contact_plays",
};

const ASSOCIATION_TARGET_COL: Record<AssociationKind, string> = {
  venue: "company_id",
  event: "event_id",
  play: "play_id",
};

export async function addContactAssociation(
  kind: AssociationKind,
  contactId: string,
  targetId: string
): Promise<ActionResult<{ id: string }>> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from(ASSOCIATION_TABLE[kind])
    .insert({ contact_id: contactId, [ASSOCIATION_TARGET_COL[kind]]: targetId })
    .select("id")
    .single();

  if (error) return { ok: false, error: error.message };
  return { ok: true, data: { id: data.id as string } };
}

export async function removeContactAssociation(
  kind: AssociationKind,
  rowId: string
): Promise<ActionResult> {
  const supabase = await createClient();
  const { error } = await supabase
    .from(ASSOCIATION_TABLE[kind])
    .delete()
    .eq("id", rowId);

  if (error) return { ok: false, error: error.message };
  return { ok: true, data: undefined };
}

// Promotes an "additional" contact association into the corresponding
// "primary" field -- the star-icon control on both sides of the additive
// lists (Contact page's additional venues/events, and the Venue/Event/Play
// page's additional contacts). Whatever previously held the primary slot
// isn't dropped: it's demoted into the same join table as a new additional
// row, so this is always a lossless, reversible swap and never needs a
// confirm step the way replacing a primary via search does.
export async function makePrimaryContact(
  kind: AssociationKind,
  contactId: string,
  targetId: string,
  joinRowId: string
): Promise<ActionResult> {
  const supabase = await createClient();

  if (kind === "venue") {
    const { data: contact } = await supabase
      .from("contacts")
      .select("company_id")
      .eq("id", contactId)
      .maybeSingle();
    const oldCompanyId = (contact?.company_id as string | null) ?? null;

    const { error } = await supabase
      .from("contacts")
      .update({ company_id: targetId })
      .eq("id", contactId);
    if (error) return { ok: false, error: error.message };

    await supabase.from("contact_venues").delete().eq("id", joinRowId);
    if (oldCompanyId && oldCompanyId !== targetId) {
      await supabase
        .from("contact_venues")
        .insert({ contact_id: contactId, company_id: oldCompanyId });
    }
    return { ok: true, data: undefined };
  }

  const table = kind === "event" ? "events" : "plays";
  const joinTable = kind === "event" ? "contact_events" : "contact_plays";
  const targetCol = kind === "event" ? "event_id" : "play_id";

  const { data: target } = await supabase
    .from(table)
    .select("primary_contact_id")
    .eq("id", targetId)
    .maybeSingle();
  const oldContactId = (target?.primary_contact_id as string | null) ?? null;

  const { error } = await supabase
    .from(table)
    .update({ primary_contact_id: contactId })
    .eq("id", targetId);
  if (error) return { ok: false, error: error.message };

  await supabase.from(joinTable).delete().eq("id", joinRowId);
  if (oldContactId && oldContactId !== contactId) {
    await supabase.from(joinTable).insert({ contact_id: oldContactId, [targetCol]: targetId });
  }
  return { ok: true, data: undefined };
}

// Artist team roster (contact_artists): unlike the venue/event/play contact
// associations above, there's no single "primary" contact for an artist --
// a Manager and a Booking Agent are different roles entirely, and each can
// hold any number of contacts. So this is its own small set of actions
// rather than reusing AssociationKind, which has no room for a role.
export type ArtistTeamRole =
  | "artist"
  | "manager"
  | "agent"
  | "tour_manager"
  | "publicist"
  | "other";

export async function addArtistTeamMember(
  artistId: string,
  contactId: string,
  role: ArtistTeamRole
): Promise<ActionResult<{ id: string }>> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("contact_artists")
    .insert({ artist_id: artistId, contact_id: contactId, role })
    .select("id")
    .single();

  if (error) return { ok: false, error: error.message };
  return { ok: true, data: { id: data.id as string } };
}

export async function removeArtistTeamMember(rowId: string): Promise<ActionResult> {
  const supabase = await createClient();
  const { error } = await supabase.from("contact_artists").delete().eq("id", rowId);

  if (error) return { ok: false, error: error.message };
  return { ok: true, data: undefined };
}

export type CompanyFuzzyMatch = {
  id: string;
  name: string;
  city: string | null;
  state: string | null;
  website: string | null;
  type: string | null;
  similarity: number;
};

// Wraps the fuzzy_match_companies() Postgres function (pg_trgm-based) so
// the quick-create flows can surface "did you mean" suggestions before
// adding a new companies row -- the same dedup mechanism /book's
// submit_offer_inquiry uses server-side, now reused here per the plan's
// "in creation too" scope. See docs/outreach-engine-plan.md, sections 4
// and 8. Short names are skipped -- under three characters there's too
// little signal for a useful trigram match.
export async function fuzzyMatchCompanies(name: string): Promise<CompanyFuzzyMatch[]> {
  const trimmed = name.trim();
  if (trimmed.length < 3) return [];
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("fuzzy_match_companies", {
    p_name: trimmed,
    p_limit: 4,
  });
  if (error || !data) return [];
  return data as CompanyFuzzyMatch[];
}

export type SearchTable = "companies" | "events" | "contacts";

export async function searchRecords(
  table: SearchTable,
  query: string
): Promise<{ id: string; label: string; sublabel: string | null }[]> {
  const supabase = await createClient();
  const nameCol = table === "contacts" ? "full_name" : "name";
  const extraCols = table === "companies" ? ", city, state" : "";

  let q = supabase
    .from(table)
    .select(`id, ${nameCol}${extraCols}`)
    .order(nameCol)
    .limit(20);

  // Archived venues/events are meant to disappear from pickers the same
  // way archived artists already do -- someone linking a new play or event
  // shouldn't land on a record that was deliberately hidden. Existing
  // links elsewhere on the site are untouched either way. Discovery-sourced
  // rows still pending their state's sample review are hidden the same way
  // -- see events.pending_state_review.
  if (table === "companies" || table === "events") {
    q = q.eq("archived", false).eq("pending_state_review", false);
  }

  if (query.trim()) {
    q = q.ilike(nameCol, `%${query.trim()}%`);
  }

  const { data } = await q;
  return (data ?? []).map((row) => {
    const r = row as unknown as Record<string, unknown>;
    const sub =
      table === "companies"
        ? [r.city, r.state].filter(Boolean).join(", ") || null
        : null;
    return { id: r.id as string, label: r[nameCol] as string, sublabel: sub };
  });
}

// Capacity/age_limit/address usually live once at the venue and rarely
// change play to play, so the New Play modal calls this right after a
// venue is picked to carry those over as a starting point -- plays has its
// own capacity/age_limit/address columns (set here, same as venue_name/
// city/state) specifically so a one-off difference at that venue (a
// private buyout with a lower cap, a seated-vs-standing age policy, a
// different load-in address for one show) can still be overridden per
// play without touching the venue record itself. Null venue fields are
// left for the caller to leave alone rather than overwrite with blanks.
export async function getVenueDefaults(id: string): Promise<{
  capacity: number | null;
  age_limit: string | null;
  address: string | null;
} | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("companies")
    .select("capacity, age_limit, address")
    .eq("id", id)
    .maybeSingle();
  return data ?? null;
}

// Small, curated list (not a growing search-as-you-type table like
// companies/events/contacts), so a plain dropdown rather than the generic
// SearchTable/RelationSearchPicker machinery. Used by the New Play modal
// and, indirectly, wherever a play's artist needs to be picked or changed.
export async function listActiveArtists(): Promise<
  { id: string; name: string }[]
> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("artists")
    .select("id, name")
    .eq("archived", false)
    .order("name");
  return data ?? [];
}

// Unfiltered (includes archived) and pre-shaped as InlineSelectField options
// -- used on an existing play's detail page, where the play may already be
// linked to an artist who's since been archived. Excluding them there would
// make that play's artist field render as blank instead of showing (and
// letting someone reassign) who it's actually linked to.
export async function listAllArtistOptions(): Promise<
  { value: string; label: string }[]
> {
  const supabase = await createClient();
  const { data } = await supabase.from("artists").select("id, name").order("name");
  return (data ?? []).map((a) => ({ value: a.id, label: a.name }));
}
