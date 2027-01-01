# Dashboard, new look and basic privacy

**Why:** the admin panel was a narrow drawer, any page address opened the app shell, and everyone could
watch every tab. Internet access is on hold; this is for the home or office network.

**Approved by the user:** sign in C, browser A (tabs on the left or on top), dashboard A, Ink theme in light
and dark. `docs/design/ui-samples-3.html` (theme "Ink") is the reference. All work stays on the `dashboard` branch,
and nothing that works today may break.

## Addresses

| Address | Who | Otherwise |
|---|---|---|
| `/login` | anyone signed out | signed in: go to the browser |
| `/browser` | anyone signed in | go to `/login` |
| `/admin` | admins | signed out: `/login?next=/admin`; not an admin: `/browser` |
| anything else | | go to the right one of the above |

The redirects are for people. The protection is on the data: every `/api` route and both WebSockets check the
session themselves, and a test walks the route table so a new route cannot be added unprotected. Open on purpose:
signing in, `/api/health` (status only), `/selftest` from the same machine, and the built JS, CSS and font files.

## Private tabs

- Only the owner can turn it on or off, not even an admin.
- Other people get nothing about the tab: no name, address, picture, sound, cursor or presence.
- Admins see that it exists and whose it is, and can close it.
- Tabs opened from a private tab, duplicates and reopened ones are private too, and it survives a restart.
- Its addresses stay out of the shared history and the activity log.
- **Not hidden:** website logins, downloads, uploads and bookmarks are still shared by everyone.

## Security

Last admin cannot be demoted or paused; changing a password asks for the current one; guesses are limited per account
as well as per address, without locking out the owner on a device they have used before; people can see and end their
sessions; admins can pause accounts and end any session; failed sign-ins record the address.

## My calls

- Typed addresses in ordinary tabs are still logged, as before. The user has not decided on that yet.
- `/admin` is a separate page load, not a client-side route: the server then checks every visit.
- Tabs nobody owns are listed under "Your tabs", because anyone may use and close them.

## Not in this round

2FA, HTTPS, hosting, video streaming, separate website logins per person, invite links, usage charts.
