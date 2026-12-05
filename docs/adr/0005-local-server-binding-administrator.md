---
status: accepted
---

# Allow the Linux broker administrator to change a live session's membership

ADR 0001 attributed every human binding change to a paired Tern client. That
is correct for the viewer UI and viewer CLI, but did not let an operator work
from a server with no paired client or Tern window. The approved exception is
a second **binding authority**, not a synthetic device or a second broker.

The Linux broker serves binding administration only on the filesystem Unix
socket `admin.sock` in its private state directory. The socket is mode `0600`,
the directory `0700`. The authority is the local broker account; it is not a
claim about which person controls that account. Never infer this role from an
SSH username, a pane, or an actor supplied by a caller. There is no TCP admin
route, relay verb, viewer URL, or model tool. Possession of the old server or
client HTTP bearer alone does not authorize the admin request.

A main OMP watch or interactive draft registers the live conversation, and may
supply its server-native Tern pane ID. A passive watch, historical membership,
title, or window-scoped pane number is not such a registration. Reject an
unknown or ambiguous selection; never create a session from an admin argument.
The broker checks the same selected connection lease, broker instance, and
binding revision at commit. A lost write response is not replayed.

Both authorities update the same protocol-3 session binding. A paired change
keeps the signed device's ID and name. An administrator change has the fixed
actor `server-admin:local` (`kind: server-admin`); that ID cannot be a client
ID. A v3 reader that drops the extra discriminator still has the reserved ID
and label. This actor cannot be invoked or bound as a client. Device policies,
explicit selection when several members are bound, and the captured owner of
outstanding work are unchanged. Human transfers still originate at the viewer.

There is no live upgrade or automatic preservation of grants: replacing the
broker starts a new generation with empty bindings. Coordinate any cutover or
rollback in a maintenance window after explicit approval.
