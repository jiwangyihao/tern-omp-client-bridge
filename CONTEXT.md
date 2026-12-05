# Client-bound remote work

A remote OMP session can use capabilities on explicitly bound client devices.
Each agent operation has one target. Human transfers originate on the client
where the person acts, independently of the session's bound devices.

## Language

**Agent host**:
The machine running the OMP session and its ordinary execution environment.
_Avoid_: local machine, when referring to the server.

**Tern client**:
A Tern application instance through which a person views and interacts with a
remote host. Several clients can view the same OMP session.
_Avoid_: SSH user, remote host.

**Client device**:
A machine that can provide its own files, execution environments, and interactive
capabilities to an OMP session.
_Avoid_: window, pane.

**This device**:
The client device on which the current Tern viewer is running. It may differ from
the device selected for agent operations.
_Avoid_: bound client, as a synonym.

**OMP session**:
The shared conversation and agent workflow hosted by OMP. It is not the same
identity as a Tern pane or a transport connection.

**Pane**:
A Tern view of a running program. Its identity provides UI context, not by itself
an OMP conversation identity.

**Authorized device**:
A paired client device manually bound to an OMP session for agent operations.
Its native Agent safety rules and operating-system permissions still apply.

**Session binding**:
The set of paired client devices a human has authorized for a conversation.
An empty set means unbound; a set with multiple members has no default member.
_Avoid_: current machine, last connected client, active window.

**Bound client**:
A device in the session binding. It need not be online, be the current viewer,
or be the target of a given invocation.

**Server binding administrator**:
The local broker OS principal authorized to manage live session bindings on the
agent host. This role is not a paired client device or an individual login identity.

**Switch actor**:
The source of a binding change: either the initiating Tern client's signed device
identity or the local server binding administrator. Never infer it from a shared
SSH username, network address, pane, or display name.

**Binding change**:
An addition to, removal from, or replacement of a session's authorized device set, attributed to its switch actor.
_Avoid_: reconnect, focus change.

**Invocation target**:
The concrete machine selected for one tool invocation. It can remain the previous
bound client after the session binding has changed.

**Client operation**:
An agent-initiated tool invocation that uses a bound client's resource or
execution capability.

**Client resource**:
A file or directory on the bound client, identified using that device's real
filesystem path. Clipboard contents are not client resources.

**Device context**:
State belonging to an agent execution context on a particular client device,
such as an Eval kernel or shell environment.

**Device handle**:
A reference to a window, browser tab, screenshot frame, device connection, or
running process owned by one client device and execution context.

**Human transfer**:
A paste or drag/drop that the person initiates on this device to place selected
content in a remote OMP draft. It does not select the agent's bound client.

**Draft attachment**:
Transferred content associated with an unsent OMP prompt, rather than a submitted
message or an automatically executed tool result.

**Pairing**:
The established relationship between a client executor and a remote bridge.
Pairing establishes device identity and a trusted transport relationship; binding
authorizes use of the device for one OMP session.
