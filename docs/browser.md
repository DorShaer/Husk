# The browser beside a chat

The Browser panel shows a page next to the conversation. You and the agent look at the same page, and you see everything the agent does on it.

![A chat beside the browser panel showing the page the agent built](images/husk-browser.png)

## Open a page

- Select **Browser** above the chat and type an address, or words to search for.
- Ask the agent to open a site, a page or the app it is building.
- When a chat writes a web page or starts a local server, Husk offers it in the panel.

The agent can look at the page, click, type, scroll and reload. It stops as soon as you type on the page. **Resume** hands the page back to it, and so does your next message, unless you typed something private.

## Apps on this computer

Pages served from this computer open directly in Husk. They cannot reach the rest of the app, and an outside site embedded in one waits for your approval.

## Websites

A website opens in Chromium inside a Docker container on your computer. The container has no network of its own, no access to your files, and is removed when the chat closes or after 30 idle minutes. Husk carries its traffic and connects to public addresses only, not to this computer or the networks it is on.

You need [Docker](https://docs.docker.com/get-started/get-docker/) for websites, not for local apps. The first time, select **Set it up**. Husk then builds the browser once, from Debian packages, and downloads about 450 MB. **Preferences > Browser** shows its state and removes it.

Downloads, file pickers and sound are off in this browser.

## Point at what should change

Use the pointer icon to work on a still of the page:

- **Select** picks an element.
- **Box** marks an area.
- **Draw** marks anything by hand.

Write what should change and send it, or add it to the message you are writing. The chat shows your words and a small picture. The agent also receives which elements you marked.

## What an agent may open

**Preferences > Browser > When an agent wants to open a page** has three choices:

| Choice | What happens |
|--------|--------------|
| Open it | Local apps and sites you named open at once. Any other site asks first. |
| Ask me first | Every page you did not name asks first. |
| Never | Agents are left without the browser. You can still open pages yourself. |

A click that is hard to take back, such as a payment or a deletion, asks you first once you have typed on that site. Passwords and codes are always yours to type.

## When something does not work

| Message | What to do |
|---------|------------|
| Docker is not running | Start Docker, then select **Check again**. |
| Docker is not open to you yet | On Linux, add your account to the `docker` group and sign in again. |
| Docker runs Windows containers | Switch Docker to Linux containers, then select **Check again**. |
| The browser could not be downloaded | Check the connection and the free disk space, then try again. |
| That address leads to your own computer or network | Websites cannot open private addresses. Open local apps as `localhost:<port>`. |
