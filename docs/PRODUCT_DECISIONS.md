# List Hub product decisions

## Groups, not only households

A group can be a household, roommates, or a shop crew. Database, API, and UI use **group**. The grocery category name **Household** stays.

## Caps (documented, not enforced)

This build does **not** enforce any owned or joined group cap. Testing and early invite-only use need unlimited groups.

Later plan limits (not code yet):

- Free: 1 owned group, about 3 joined groups.
- Paid: more owned and joined groups.
- Grandfather people who already belong to more than the free limits if those limits land later.

Open self-serve signup with no caps would rely on Supabase Auth rate limits only. That path is off by default (invite-only). Invite-only is the current abuse control.

To turn self-serve back on: `select public.lh_set_self_serve_signup(true);` Leave Auth "Allow new users to sign up" ON so invitees can create Auth users. Client gating is `shouldCreateUser`; SQL gating is `lh_create_own_group` plus `lh_auth_hint.can_signup`.

## All lists view

The list switcher starts with an **All** chip. It shows every open item across active lists in one vertical view. Default grouping is by list. Mix together (newest first) and group by store area are remembered in `localStorage`. Adding from All uses an Add to picker. Starting a trip from All preselects every active list. Single-list chips, add, and trips stay as they were.

## Kroger aisles

Optional per group. Store a Kroger `locationId` only. Fetch aisle data at request time. No long-lived aisle table, no price comparison, no Kroger credentials in this repo.
