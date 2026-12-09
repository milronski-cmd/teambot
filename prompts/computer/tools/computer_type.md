Type text on the user's own screen, into the focused element, or into the element given by element_token (with its pid and window_id). Optional: delay_ms between keys.
Needs the TeamBot desktop app running and the PC unlocked; you take the keyboard only when the user is away or has allowed it, and this call waits until then. The typed text is not written to the audit log, only its length.
