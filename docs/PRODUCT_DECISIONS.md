# List Hub product decisions

## Groups, not only households

A group can be a household, roommates, or a shop crew. Database, API, and UI use **group**. The grocery category name **Household** stays.

## Personal space + shared groups

Every List Hub member gets a **Personal** space (an auto-provisioned `is_personal` group, single member, no invites), created when they join (invite, existing membership backfill, or self-serve group) — not on a bare Auth user, so invite-only still refuses unknown emails. Shared groups are how people share lists. Chris and Ellen each have their own Personal space; Pollock Home stays a shared group that holds the household List and Wishlist. The main app shows shared lists and that user's Personal lists together (All, plus chips to filter by space). Creating or moving a custom list picks **Personal (only me)** or a shared group. Built-in List and Wishlist cannot leave their shared group. Existing private lists inside a shared group are not auto-moved; the owner can move them into Personal from list settings (`lh_move_list`).

## Caps (documented, not enforced)

This build does **not** enforce any owned or joined group cap. Testing and early invite-only use need unlimited groups.

Later plan limits (not code yet):

- Free: 1 owned group, about 3 joined groups.
- Paid: more owned and joined groups.
- Grandfather people who already belong to more than the free limits if those limits land later.

Open self-serve signup with no caps would rely on Supabase Auth rate limits only. That path is off by default (invite-only). Invite-only is the current abuse control.

To turn self-serve back on: `select public.lh_set_self_serve_signup(true);` Leave Auth "Allow new users to sign up" ON so invitees can create Auth users. Client gating is `shouldCreateUser`; SQL gating is `lh_create_own_group` plus `lh_auth_hint.can_signup`.

## All lists view

The list switcher starts with an **All** chip. It shows every open item across active lists **the signed-in member can see** in one vertical view. Default grouping is by list. Mix together (newest first) and group by store area are remembered in `localStorage`. Adding from All uses an Add to picker. Starting a trip from All preselects every active list. Single-list chips, add, and trips stay as they were.

## Per-list visibility

Custom lists have `visibility`: **group** (everyone in the group, default and the setting for existing lists), **private** (creator only), or **selected** (creator plus chosen group members in `list_hub.list_members`). Built-in List and Wishlist stay group-wide. Only the creator (or the group owner if `created_by` is null on a legacy list) can change access. RLS and `lh_bootstrap` hide restricted lists and their items from other members. Group-wide agent tokens see only `visibility=group` lists; a list-scoped token can still reach that one list.

## Kroger aisles

Optional per group. Store a Kroger `locationId` only. Fetch aisle data at request time. No long-lived aisle table, no price comparison, no Kroger credentials in this repo.
