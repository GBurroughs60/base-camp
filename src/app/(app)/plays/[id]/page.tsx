import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import ContractUpload from "./ContractUpload";
import InlineEditField from "@/components/inline/InlineEditField";
import CopyButton from "@/components/inline/CopyButton";
import InlineLocationField from "@/components/inline/InlineLocationField";
import InlineRelationField from "@/components/inline/InlineRelationField";
import InlineSelectField from "@/components/inline/InlineSelectField";
import { listAllArtistOptions } from "@/app/actions/records";
import { listAttributableTeamMembers } from "@/app/actions/userProfiles";
import AdditionalContacts, {
  type LinkedContactItem,
} from "@/components/inline/AdditionalContacts";
import RecordActionsMenu from "@/components/inline/RecordActionsMenu";
import InlineBooleanChip from "@/components/inline/InlineBooleanChip";
import TicketTierField from "@/components/inline/TicketTierField";
import ExpenseField from "@/components/inline/ExpenseField";
import {
  type PlayStatus,
  PLAY_STATUS_OPTIONS,
  PLAY_STATUS_BADGE_CLASSES,
} from "@/lib/playStatus";
import type { SavedPriceTier, SavedActualTier } from "@/lib/ticketTiers";
import type { SavedExpense } from "@/lib/settlementExpenses";

// Settlement report (docs/operations-accounting-plan.md section 4) --
// structured three-way rebook recommendation, not yes/no. The *why* behind
// "with reservations" or "no" lives in promoter_notes/notes right next to
// this field, not in the value itself -- see the doc for the reasoning.
const WOULD_PLAY_AGAIN_OPTIONS = [
  { value: "yes", label: "Yes" },
  { value: "no", label: "No" },
  { value: "with_reservations", label: "With reservations" },
];

export default async function PlayDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const supabase = await createClient();

  const { data: play } = await supabase
    .from("plays")
    .select(
      `id, show_date, set_type, status, artist_id, attendance, tickets_sold, ticket_price, gross_revenue,
       ticket_price_tiers, actual_ticket_tiers,
       gross_merch_sales, band_percentage, guarantee_amount, amount_due_to_agency,
       management_commission_pct, management_commission_amount,
       booking_agent_commission_pct, booking_agent_commission_amount,
       booking_agent_user_id,
       contract_status, contract_due_date, deposit_status, deposit_amount, deposit_due_date,
       deposit_instructions,
       final_payment_received, capacity, age_limit, deal_terms, bill_position,
       other_artists_on_bill, notes, details, venue_name, city, state, address, show_type,
       walkout_amount, settlement_expenses, weather_summary, other_events_in_town,
       promoter_notes, would_play_again,
       show_time, show_length, radius_clause,
       production_contact_name, production_contact_info, production_provided,
       food_provided, drinks_provided, hotel_provided, travel_provided,
       contract_file_path, contract_file_name, contract_uploaded_at,
       governing_law_state, approval_responded_at, approved_by_other_name,
       event_id, venue_id,
       artists(id, name),
       events(id, name, is_public),
       venue:companies!plays_venue_id_fkey(id, name, city, state, phone, website),
       primary_contact:contacts!tour_stops_primary_contact_id_fkey(id, full_name, email, phone),
       approved_by:contacts!plays_approved_by_contact_id_fkey(id, full_name)`
    )
    .eq("id", id)
    .maybeSingle();

  if (!play) notFound();

  const artistOptions = await listAllArtistOptions();
  const teamMembers = await listAttributableTeamMembers();
  // "Unassigned" (empty-string value -> null, same InlineSelectField
  // convention as every other optional select on this page) plus every
  // Base Camp account, a teammate with no display name yet shown
  // generically rather than by email -- see
  // listAttributableTeamMembers' own comment for why no email is
  // available here at all.
  const bookingAgentOptions = [
    { value: "", label: "Unassigned" },
    ...teamMembers.map((m) => ({ value: m.id, label: m.displayName ?? "A teammate" })),
  ];

  const artist = play.artists as unknown as { id: string; name: string } | null;
  const event = play.events as unknown as
    | { id: string; name: string; is_public: boolean }
    | null;
  const venue = play.venue as unknown as
    | { id: string; name: string; city: string | null; state: string | null; phone: string | null; website: string | null }
    | null;
  const contact = play.primary_contact as unknown as
    | { id: string; full_name: string; email: string | null; phone: string | null }
    | null;
  // Post-show actuals: if none have been entered yet, seed the editor from
  // whatever was quoted pre-show (quantity 0) as a convenient starting
  // point -- purely a display default, nothing is written until the user
  // actually edits a row. Once real actuals exist, tickets_sold/gross_revenue
  // become computed read-only totals (kept in sync by a DB trigger) rather
  // than separately-editable numbers, so there's only ever one place to
  // change them.
  const storedActualTiers = (play.actual_ticket_tiers as unknown as SavedActualTier[] | null) ?? [];
  const quotedTiers = (play.ticket_price_tiers as unknown as SavedPriceTier[] | null) ?? [];
  const hasActualTiers = storedActualTiers.length > 0;
  // Seeding priority when no actuals exist yet: quoted pre-show tiers first,
  // then the legacy single ticket_price/tickets_sold scalars (so an older
  // play that only ever had those two plain fields doesn't lose access to
  // them now that this editor is the only ticket-price UI on the page).
  const displayActualTiers: SavedActualTier[] = hasActualTiers
    ? storedActualTiers
    : quotedTiers.length > 0
      ? quotedTiers.map((t) => ({ label: t.label, price: t.price, quantity: 0 }))
      : play.ticket_price != null
        ? [{ label: "", price: play.ticket_price, quantity: play.tickets_sold ?? 0 }]
        : [];

  const approvedBy = play.approved_by as unknown as { id: string; full_name: string } | null;
  const respondedByName = approvedBy?.full_name ?? play.approved_by_other_name;
  const details = (play.details as Record<string, unknown> | null) ?? {};
  const detailEntries = Object.entries(details).filter(
    ([, v]) => v !== null && v !== undefined && v !== ""
  );

  const { data: linkedContactsData } = await supabase
    .from("contact_plays")
    .select("id, contacts(id, full_name)")
    .eq("play_id", id)
    .order("created_at");

  const linkedContacts: LinkedContactItem[] = (linkedContactsData ?? [])
    .map((row) => {
      const c = row.contacts as unknown as { id: string; full_name: string } | null;
      return c ? { rowId: row.id, contactId: c.id, label: c.full_name } : null;
    })
    .filter((v): v is LinkedContactItem => v !== null);

  const backHref = event ? `/events/${event.id}` : "/plays";
  const backLabel = event ? `← ${event.name}` : "← All plays";
  const playName = [artist?.name, venue?.name ?? play.venue_name, play.show_date]
    .filter(Boolean)
    .join(" — ") || "this play";

  return (
    <div>
      <div className="flex items-center justify-between">
        <Link
          href={backHref}
          className="text-sm text-black/60 dark:text-white/60 hover:text-black dark:hover:text-white"
        >
          {backLabel}
        </Link>
        <RecordActionsMenu table="plays" id={play.id} name={playName} />
      </div>

      <div className="flex items-start justify-between mt-3 mb-6">
        <div>
          <h1 className="font-display text-3xl font-medium mb-1">
            <InlineSelectField
              table="plays"
              id={play.id}
              field="artist_id"
              value={play.artist_id}
              options={artistOptions}
            />
          </h1>
          <p className="text-black/60 dark:text-white/60 flex flex-wrap items-center gap-x-1">
            <InlineEditField
              table="plays"
              id={play.id}
              field="show_date"
              value={play.show_date}
              type="date"
              format="date"
              placeholder="Add date"
            />
            <span>·</span>
            <InlineEditField
              table="plays"
              id={play.id}
              field="set_type"
              value={play.set_type}
              placeholder="Add set type"
            />
          </p>
        </div>
        <span
          className={`text-xs px-2.5 py-1 rounded-full border whitespace-nowrap ${
            PLAY_STATUS_BADGE_CLASSES[play.status as PlayStatus]
          }`}
        >
          <InlineSelectField
            table="plays"
            id={play.id}
            field="status"
            value={play.status}
            options={PLAY_STATUS_OPTIONS}
          />
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
        <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 bg-white dark:bg-neutral-900">
          <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-3">
            Event
          </h2>
          <InlineRelationField
            table="plays"
            id={play.id}
            field="event_id"
            relatedTable="events"
            value={event ? { id: event.id, label: event.name } : null}
            placeholder="No event — this is a plain venue date"
            className="text-sm font-medium"
          />
        </div>

        <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 bg-white dark:bg-neutral-900">
          <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-3">
            Venue
          </h2>
          <div className="text-sm space-y-1">
            <InlineRelationField
              table="plays"
              id={play.id}
              field="venue_id"
              relatedTable="companies"
              value={venue ? { id: venue.id, label: venue.name } : null}
              placeholder="No linked venue record"
              className="font-medium"
              prefill={{
                name: play.venue_name,
                city: play.city,
                state: play.state,
                address: play.address,
              }}
            />
            {venue ? (
              <div className="text-black/60 dark:text-white/60">
                {[venue.city, venue.state].filter(Boolean).join(", ") || "—"}
              </div>
            ) : (
              <div className="text-black/60 dark:text-white/60 flex flex-wrap items-center gap-x-1">
                <InlineEditField
                  table="plays"
                  id={play.id}
                  field="venue_name"
                  value={play.venue_name}
                  placeholder="Add venue name"
                />
                <span>·</span>
                <InlineLocationField
                  table="plays"
                  id={play.id}
                  city={play.city}
                  state={play.state}
                />
              </div>
            )}
            <div className="text-black/60 dark:text-white/60 flex flex-wrap items-center gap-x-1">
              <InlineEditField
                table="plays"
                id={play.id}
                field="address"
                value={play.address}
                placeholder="Add address"
              />
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
        <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 bg-white dark:bg-neutral-900">
          <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-3">
            Deal
          </h2>
          <dl className="text-sm grid grid-cols-2 gap-y-2">
            <dt className="text-black/50 dark:text-white/50">Guarantee</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="guarantee_amount" value={play.guarantee_amount} type="number" format="money" placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50" title="Who at Ridge gets commission credit for this booking -- not the artist's own outside representation (that's the Team card on the artist page).">
              Booking agent (internal)
            </dt>
            <dd>
              <InlineSelectField
                table="plays"
                id={play.id}
                field="booking_agent_user_id"
                value={play.booking_agent_user_id}
                options={bookingAgentOptions}
              />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Deal terms</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="deal_terms" value={play.deal_terms} placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Radius clause</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="radius_clause" value={play.radius_clause} placeholder="N/A" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Performance time</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="show_time" value={play.show_time} placeholder="Per advance" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Performance duration</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="show_length" value={play.show_length} placeholder="Per advance" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Billing</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="bill_position" value={play.bill_position} placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Other artists on bill</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="other_artists_on_bill" value={play.other_artists_on_bill} placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Capacity</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="capacity" value={play.capacity} type="number" placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Age limit</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="age_limit" value={play.age_limit} placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Show type</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="show_type" value={play.show_type} placeholder="Add" />
            </dd>
          </dl>
        </div>

        <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 bg-white dark:bg-neutral-900">
          <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-3">
            Settlement
          </h2>
          <dl className="text-sm grid grid-cols-2 gap-y-2">
            <dt className="text-black/50 dark:text-white/50">Walkout (total, excl. merch)</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="walkout_amount" value={play.walkout_amount} type="number" format="money" placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Attendance</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="attendance" value={play.attendance} type="number" placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Tickets sold</dt>
            <dd>
              {hasActualTiers ? (
                <span title="Computed from the ticket tiers below">{play.tickets_sold ?? 0}</span>
              ) : (
                <InlineEditField table="plays" id={play.id} field="tickets_sold" value={play.tickets_sold} type="number" placeholder="Add" />
              )}
            </dd>
            <dt className="text-black/50 dark:text-white/50">Gross revenue</dt>
            <dd>
              {hasActualTiers ? (
                <span title="Computed from the ticket tiers below">
                  {play.gross_revenue != null
                    ? Number(play.gross_revenue).toLocaleString("en-US", { style: "currency", currency: "USD" })
                    : "$0.00"}
                </span>
              ) : (
                <InlineEditField table="plays" id={play.id} field="gross_revenue" value={play.gross_revenue} type="number" format="money" placeholder="Add" />
              )}
            </dd>
            <dt className="text-black/50 dark:text-white/50">Gross merch sales</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="gross_merch_sales" value={play.gross_merch_sales} type="number" format="money" placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Band %</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="band_percentage" value={play.band_percentage} type="number" format="percent" placeholder="Add" />
            </dd>
          </dl>
          <p className="text-xs text-black/40 dark:text-white/40 mt-2">
            Walkout is the real, reconciled total the artist walked out with
            that night, excluding merch -- once it&apos;s set, it replaces the
            Guarantee (set on the Deal card above) as the commission basis,
            per the formula in the operations plan.
          </p>
          <div className="mt-4 pt-4 border-t border-black/10 dark:border-white/10">
            <div className="text-xs font-medium text-black/50 dark:text-white/50 mb-2 uppercase tracking-wide">
              Actual ticket tiers
            </div>
            <TicketTierField
              table="plays"
              id={play.id}
              field="actual_ticket_tiers"
              tiers={displayActualTiers}
              withQuantity
              priceLabel="Price"
            />
            <p className="text-xs text-black/40 dark:text-white/40 mt-2">
              {hasActualTiers
                ? "Tickets sold and gross revenue above are computed from these rows."
                : quotedTiers.length > 0
                  ? "Seeded from the quoted tiers on the contract (quantity 0) -- edit any row to start tracking actuals."
                  : play.ticket_price != null
                    ? "Seeded from this play's earlier single ticket price -- edit any row to start tracking actuals here instead."
                    : "Optional -- add a row per price point (e.g. ADV/DOS/VIP) to track actual sales; not required."}
            </p>
          </div>
          <div className="mt-4 pt-4 border-t border-black/10 dark:border-white/10">
            <div className="text-xs font-medium text-black/50 dark:text-white/50 mb-2 uppercase tracking-wide">
              Expenses
            </div>
            <ExpenseField
              table="plays"
              id={play.id}
              field="settlement_expenses"
              expenses={(play.settlement_expenses as unknown as SavedExpense[] | null) ?? []}
            />
            <p className="text-xs text-black/40 dark:text-white/40 mt-2">
              Day-of costs the artist paid out of pocket (sound engineer tips,
              etc.) -- optional, informational only, never part of the
              commission math above.
            </p>
          </div>
          <div className="mt-4 pt-4 border-t border-black/10 dark:border-white/10">
            <div className="text-xs font-medium text-black/50 dark:text-white/50 mb-2 uppercase tracking-wide">
              Post-show report
            </div>
            <dl className="text-sm grid grid-cols-2 gap-y-2">
              <dt className="text-black/50 dark:text-white/50">Weather</dt>
              <dd>
                <InlineEditField table="plays" id={play.id} field="weather_summary" value={play.weather_summary} placeholder="Add" />
              </dd>
              <dt className="text-black/50 dark:text-white/50">Other events in town</dt>
              <dd>
                <InlineEditField table="plays" id={play.id} field="other_events_in_town" value={play.other_events_in_town} placeholder="Add" />
              </dd>
              <dt className="text-black/50 dark:text-white/50">Promoter notes</dt>
              <dd>
                <InlineEditField table="plays" id={play.id} field="promoter_notes" value={play.promoter_notes} placeholder="Add" />
              </dd>
              <dt className="text-black/50 dark:text-white/50">Would play again?</dt>
              <dd>
                <InlineSelectField
                  table="plays"
                  id={play.id}
                  field="would_play_again"
                  value={play.would_play_again}
                  options={WOULD_PLAY_AGAIN_OPTIONS}
                />
              </dd>
            </dl>
            <p className="text-xs text-black/40 dark:text-white/40 mt-2">
              Weather is manually entered for now -- a future build pass
              auto-fetches it from the show date and location. The rebook
              answer is deliberately decisive (Yes / No / With reservations);
              put the &quot;why&quot; in Promoter notes or the general Notes
              field below.
            </p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
        <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 bg-white dark:bg-neutral-900">
          <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-3">
            Contract &amp; Payment
          </h2>
          <dl className="text-sm grid grid-cols-2 gap-y-2">
            <dt className="text-black/50 dark:text-white/50">Contract status</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="contract_status" value={play.contract_status} placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Contract due</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="contract_due_date" value={play.contract_due_date} type="date" format="date" placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Deposit</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="deposit_amount" value={play.deposit_amount} type="number" format="money" placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Deposit due</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="deposit_due_date" value={play.deposit_due_date} type="date" format="date" placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Deposit instructions</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="deposit_instructions" value={play.deposit_instructions} placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Deposit status</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="deposit_status" value={play.deposit_status} placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Final payment</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="final_payment_received" value={play.final_payment_received} placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Amount due to agency</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="amount_due_to_agency" value={play.amount_due_to_agency} type="number" format="money" placeholder="Add" />
            </dd>
            <dt className="text-black/50 dark:text-white/50">Governing law</dt>
            <dd>
              <InlineEditField table="plays" id={play.id} field="governing_law_state" value={play.governing_law_state} placeholder="Add" />
            </dd>
          </dl>
          {respondedByName && (
            <p className="text-xs text-black/40 dark:text-white/40 mt-3 pt-3 border-t border-black/10 dark:border-white/10">
              Approved/declined by {respondedByName}
              {play.approval_responded_at && (
                <>
                  {" "}
                  on{" "}
                  {new Date(play.approval_responded_at).toLocaleDateString("en-US", {
                    dateStyle: "medium",
                  })}
                </>
              )}
            </p>
          )}
        </div>

        <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 bg-white dark:bg-neutral-900">
          <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-3">
            Contract File
          </h2>
          <ContractUpload
            playId={play.id}
            filePath={play.contract_file_path}
            fileName={play.contract_file_name}
            uploadedAt={play.contract_uploaded_at}
          />
          <div className="mt-3 pt-3 border-t border-black/10 dark:border-white/10">
            <Link
              href={`/plays/${play.id}/contract`}
              className="text-xs bg-ridge-orange hover:bg-ridge-orange-dark text-white rounded-md px-3 py-1.5 inline-block"
            >
              Open Contract Review
            </Link>
            <p className="text-xs text-black/40 dark:text-white/40 mt-2">
              Review every contract field against this play&apos;s data, fix anything wrong, and
              send it out for e-signature once it&apos;s ready -- the artist rep and the buyer both
              sign electronically from there. Generating or regenerating saves the result above as
              the Contract File (replacing whatever was there before) -- nothing is generated or
              sent automatically until you do that.
            </p>
          </div>
        </div>
      </div>

      <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 mb-4 bg-white dark:bg-neutral-900">
        <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-3">
          Contact
        </h2>
        <div className="text-sm space-y-1">
          <InlineRelationField
            table="plays"
            id={play.id}
            field="primary_contact_id"
            relatedTable="contacts"
            value={contact ? { id: contact.id, label: contact.full_name } : null}
            placeholder="No contact on file"
            className="font-medium"
            confirmSwitch
          />
          {contact && (
            <>
              {contact.email && (
                <div className="text-black/60 dark:text-white/60 inline-flex items-center gap-1.5">
                  {contact.email}
                  <CopyButton value={contact.email} />
                </div>
              )}
              {contact.phone && (
                <div className="text-black/60 dark:text-white/60">{contact.phone}</div>
              )}
            </>
          )}
        </div>

        <div className="mt-4 pt-4 border-t border-black/10 dark:border-white/10">
          <div className="text-xs font-medium text-black/50 dark:text-white/50 mb-2 uppercase tracking-wide">
            Additional Contacts
          </div>
          <AdditionalContacts
            kind="play"
            targetId={play.id}
            items={linkedContacts}
            bordered={false}
          />
        </div>
      </div>

      <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 mb-4 bg-white dark:bg-neutral-900">
        <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-3">
          Production &amp; Hospitality
        </h2>
        <dl className="text-sm grid grid-cols-2 gap-y-2 mb-3">
          <dt className="text-black/50 dark:text-white/50">Production contact</dt>
          <dd>
            <InlineEditField table="plays" id={play.id} field="production_contact_name" value={play.production_contact_name} placeholder="Add" />
          </dd>
          <dt className="text-black/50 dark:text-white/50">Cell or email</dt>
          <dd>
            <InlineEditField table="plays" id={play.id} field="production_contact_info" value={play.production_contact_info} placeholder="Add" />
          </dd>
        </dl>
        <div className="flex flex-wrap gap-2">
          <InlineBooleanChip table="plays" id={play.id} field="production_provided" value={play.production_provided} label="Production" />
          <InlineBooleanChip table="plays" id={play.id} field="food_provided" value={play.food_provided} label="Food" />
          <InlineBooleanChip table="plays" id={play.id} field="drinks_provided" value={play.drinks_provided} label="Drinks" />
          <InlineBooleanChip table="plays" id={play.id} field="hotel_provided" value={play.hotel_provided} label="Hotel" />
          <InlineBooleanChip table="plays" id={play.id} field="travel_provided" value={play.travel_provided} label="Travel" />
        </div>
      </div>

      {detailEntries.length > 0 && (
        <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 mb-4 bg-white dark:bg-neutral-900">
          <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-3">
            Show Details
          </h2>
          <dl className="text-sm grid grid-cols-2 gap-y-2">
            {detailEntries.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-black/50 dark:text-white/50 capitalize">
                  {/* Historical import field names from the raw spreadsheet use
                      "B2S" (the old B2S Group name) -- shown as "Management"
                      going forward without touching the stored data. */}
                  {k.replace(/_/g, " ").replace(/B2S/g, "Management")}
                </dt>
                <dd>{String(v)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      <div className="border border-black/10 dark:border-white/10 rounded-lg p-5 bg-white dark:bg-neutral-900 flex flex-col min-h-[220px]">
        <h2 className="text-sm font-medium text-black/60 dark:text-white/60 mb-2">
          Notes
        </h2>
        <div className="text-sm flex-1">
          <InlineEditField table="plays" id={play.id} field="notes" value={play.notes} type="textarea" placeholder="Add notes" />
        </div>
      </div>
    </div>
  );
}
