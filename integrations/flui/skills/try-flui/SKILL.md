---
name: try-flui
description: Takes someone from "I want to try Flui" to a working Flui on screen. Use when the user wants to try, test, see or explore Flui, look at an example cluster, its network, firewall, logs or metrics, run the Flui demo in Docker, or deploy an image of their own to see how Flui works.
---

# Try Flui

Answer in the user's language. Never say that something works before you have checked it.

## 1. Ask the server what is open

Call `try_flui` on the `flui` server. Pass `mode` and `scenario` only when the user already said what they want.

- **They did not choose:** offer every way in one message, each with its link or command. Do not ask a question first.
- **They chose:** go straight there and name the others in one line.
- **A way is closed:** say what the server says about it and offer the ways that work. Never write a link or a command the server did not give.

If the server does not answer, say so and point to https://flui.cloud/try, which shows the same ways. Do not rebuild a command from memory.

Write links in full. Keep the labels: the browser demo shows **example data**, Docker is a **simulation**, the space by invitation is **real**.

## 2. In the browser

Give the link. If you can open a browser and the user agrees, open it. It needs no account.

## 3. In Docker, on the user's computer

Only when you can run commands on that computer. Otherwise give the commands and say that the user runs them.

1. Run the check command. If Docker is missing or stopped, say so and offer the browser link for the same scenario.
2. Say what is about to happen: one image is downloaded, one container starts, it answers only on this computer, and nothing real is created. Wait for a yes.
3. Run the start command exactly as given. If the port is in use, change it in every place it appears.
4. Wait until the address answers, for up to two minutes. If it does not, show the last lines of `docker logs` for the container instead of guessing.
5. Give the link the server returned for the scenario, then the command that removes the demo.

6. Offer to act on the demo from the conversation. If they want it, run the connect command and add what it prints: it holds a key that opens this copy of the demo only. New tools may need a new session.

To outgrow the one server, press _Simulate more visitors_ in the dashboard, or run `docker exec flui-demo flui-demo load on`. Raising the minimum and adding the server each wait for the person's approval on the page Flui names: give them that link, and never open it to approve for them.

A server, a network or a price in this demo is simulated. Say so when you report it.

## 4. Deploying for real

It works by invitation. Give the page to ask for one, or the page to sign in for somebody who already has it. Asking is not having: do not say that a space is ready.

Never ask for the user's email, invitation link, password or key in the conversation.
