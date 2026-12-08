/* Shared with account/src/main/resources/panel in the Parlons repository. */
(() => {
  'use strict';

  const topics = {
    desktop: {
      title: 'Use this computer as my host',
      summary: 'Start the Parlons Node, pair your phone, and check that both show the same chats.',
      steps: [
        { title: 'Start the Parlons Node', route: 'desktop', body: [
          'In the desktop app, open Parlons. If you see Switch to the Parlons Node, review the restart prompt and confirm when you are ready. This uses the existing Minima wallet and data directory.',
          'Wait for the Parlons account to start. Open the Parlons panel from this screen. If the switch is unavailable, read the reason shown by the app. If the account fails to start, open the desktop Logs and check the first error before trying again.'
        ] },
        { title: 'Keep the host reachable', route: 'node', body: [
          'Your Parlons account lives on the machine running the node. Keep the node running, connected to the internet, and out of sleep whenever you want your phone to reach the account.',
          'In the Parlons panel, open Node and check that relays are attached. Basic account pairing uses outbound connectivity. You do not need to expose the local web panel or the Minima RPC port.'
        ] },
        { title: 'Pair your phone and verify', route: 'devices', body: [
          'Open Devices in the Parlons panel. Follow Pair my own phone to set the admin password and issue an invitation. Pair the phone using the Parlons Cloud app.',
          'Open the same chat on both devices. Send a message from the phone and check that it appears on the desktop. Test again with the phone on mobile data while the host stays online.'
        ], related: 'owner' }
      ]
    },
    owner: {
      title: 'Pair my own phone',
      summary: 'Give another device access to the same account, contacts, and conversations.',
      steps: [
        { title: 'Set the admin pairing password', route: 'devices', body: [
          'On the machine that hosts your account, open the Parlons panel and select Devices. Under Set admin pairing password, enter and confirm a password of at least 10 characters. Save it somewhere safe.',
          'The password protects new owner invitations. If you already set it, use the existing password. The phone only needs the invitation when pairing with a valid code.'
        ] },
        { title: 'Create an owner invitation', route: 'devices', body: [
          'In Pair your own device, enter the admin password and select New pairing code. Keep the QR on screen or select Copy invite to transfer the full invitation privately to your own device.',
          'The code can be used once. Creating a new code replaces the old one. An owner invitation gives access to the account and any wallet or node controls it supports. Give friends a separate hosted account.'
        ] },
        { title: 'Finish setup on the phone', body: [
          'On Android, install the Parlons Cloud app from the Parlons project releases. On iPhone, use the private Parlons app if you have access to that build.',
          'On the phone’s pairing screen, scan the QR or paste the full invitation. Select Connect & pair. Allow notifications and check that the account’s address and conversations match the host.'
        ] },
        { title: 'Pair without an invitation code', route: 'devices', body: [
          'Paste the account address on the new phone and leave the pairing code blank. Start pairing. An already paired device or the host panel will show a request.',
          'In Devices on the host, or Node on an already paired phone, compare the requesting device key with the one shown on the new phone. Approve only if they match. Reopen the phone app if it still shows the waiting screen.'
        ] }
      ]
    },
    guest: {
      title: 'Use an invitation someone sent me',
      summary: 'Connect to an account hosted by someone else.',
      steps: [
        { title: 'Check who issued the invitation', body: [
          'Ask the host to create a separate hosted account for you and send its invitation privately. The invitation contains an account address beginning with MAX# and a one-time pairing code.',
          'Choose a host you trust. The host machine stores your account and can read stored data. Built-in guest accounts are for chat, calls and files. Wallet and host controls are unavailable on those accounts.'
        ] },
        { title: 'Connect from your phone', body: [
          'Open Parlons Cloud on Android, or the private Parlons app on iPhone if available to you. Scan the invitation QR or paste the complete invitation and select Connect & pair.',
          'If the code is rejected, ask the host for a fresh invitation. If it says it cannot reach the account, ask the host to check whether your account is running.'
        ] },
        { title: 'Check your account and save a backup', body: [
          'Allow notifications, send a test message, and check that you can receive a reply. Give contacts your public Parlons address from the app and keep your invitation private.',
          'On a paired phone, use More → Settings → Keys & backup to export an encrypted account backup. Keep it if you might move to your own host later.'
        ], related: 'backup' }
      ]
    },
    guests: {
      title: 'Host an account for someone else',
      summary: 'Enable hosted accounts, create a guest invitation, and pause or resume service.',
      steps: [
        { title: 'Enable guest hosting', route: 'devices', body: [
          'On the host, open the Parlons panel and select Devices. Set your admin pairing password first. Under Hosted accounts, select Enable hosting and review the confirmation.',
          'This machine will store guest account keys and data and must stay online. After enabling, wait for startup and select Refresh. If Hosted accounts is missing, check that you are in the owner panel on a host that supports hosting.'
        ] },
        { title: 'Create a separate guest account', route: 'devices', body: [
          'Enter a name in Hosted accounts and select Create account. Wait for the account to be online. On its row, select Show invitation, then use the QR or Copy tenant invite.',
          'Share that guest invitation privately. The recipient pairs it in Parlons Cloud. Keep the invitation under Pair your own device for your own devices.'
        ] },
        { title: 'Manage guests and downtime', route: 'devices', body: [
          'Use Refresh to check the list. Pause takes an individual account offline and keeps its data. Resume brings it back. If you are moving an account, have its owner export an encrypted backup before pausing it.',
          'Stop hosting takes the guest accounts offline and preserves them. Enable hosting starts the service again. The owner account can keep running separately.'
        ] }
      ]
    },
    devices: {
      title: 'Manage devices and passwords',
      summary: 'Approve a request, revoke a lost phone, or change the pairing password.',
      steps: [
        { title: 'Review the device list', route: 'devices', body: [
          'Open Devices in the host’s Parlons panel. On a paired phone, open Node. Compare device names and keys before approving a pending request. Ignore an unexpected request.',
          'To disconnect a lost or retired phone, select Revoke beside the matching device and confirm. Unpair this device on the phone clears its pairing locally. Revoke it on the host as well to remove its access.'
        ] },
        { title: 'Change the owner invitation password', route: 'devices', body: [
          'In the host’s Devices page, open Change admin pairing password. Enter the current password and confirm the new one. For an additional phone, you can also approve the matching pending device from an already paired device.',
          'Review the paired-device list if you think an invitation was shared. Revoke devices you do not recognise. Changing the invitation password does not replace that review.'
        ] }
      ]
    },
    backup: {
      title: 'Back up or move an account',
      summary: 'Protect the identity and chat history, or move them to a new host.',
      steps: [
        { title: 'Export an encrypted account backup', body: [
          'On a paired Android phone, open More → Settings → Keys & backup → Back up account. Enter and repeat a passphrase of at least six characters. Save the encrypted .pbk and keep its passphrase separately. You will need both to restore.',
          'A .pbk can include your contacts and chat history. Keep copies of important media and private files separately. A recovery phrase restores the identity alone. Keep the words offline, as they may also control funds.'
        ] },
        { title: 'Stop the old identity before moving it', body: [
          'Verify you can access the backup and arrange downtime. Stop the old account, or ask your host to pause it. Keep just one running copy of the identity.',
          'Devices paired to one account share its conversations. Restoring the same identity on two running nodes produces two separate stores and can cause delivery problems. It can also risk reusing wallet signing keys.'
        ] },
        { title: 'Restore and verify on the destination', body: [
          'For an existing Parlons Node, use More → Settings → Keys & backup → Import identity or backup on an Android phone already paired with the destination. Choose the .pbk and its passphrase, select Review import, and check the incoming address before confirming Import & restart.',
          'The import replaces the destination’s Parlons identity and chat data. Back up that account first if you need it. For a standalone Cloud host, restore into an empty data folder before starting the service. Reopen the phone app and verify the address, contacts, and a test message before retiring the old host.'
        ] }
      ]
    },
    server: {
      title: 'Run an account on a separate server',
      summary: 'Use an always-on machine or a trusted host when this computer sleeps.',
      steps: [
        { title: 'Choose the type of host', body: [
          'Use a machine you control that stays online, such as a spare computer, Raspberry Pi, or VPS. The standalone Parlons Cloud host runs the account without a full desktop. A Parlons Node runs a Minima node alongside it.',
          'If someone else already hosts your account, ask them for an invitation and follow Use an invitation someone sent me. A relay helps carry traffic and find an address. It does not run your personal chat account for you.'
        ], related: 'guest' },
        { title: 'Install on the machine that will stay online', body: [
          'On the machine that will run the account, run the official installer for your operating system. It starts the host and shows the account address and pairing invitation.',
          'Preserve the host’s data directory during updates. Basic account access needs outbound internet. Keep the account panel local to the host.'
        ], commands: [
          ['Mac, Linux, Raspberry Pi or VPS', 'curl -fsSLO https://raw.githubusercontent.com/eurobuddha/maxima/main/ops/get-parlons-cloud.sh\nbash get-parlons-cloud.sh'],
          ['Windows PowerShell', 'Invoke-WebRequest https://raw.githubusercontent.com/eurobuddha/maxima/main/ops/get-parlons-cloud.ps1 -OutFile get-parlons-cloud.ps1\n.\\get-parlons-cloud.ps1']
        ], link: ['Parlons Cloud host setup', 'https://github.com/eurobuddha/maxima/blob/main/docs/manuals/parlons-cloud-portal.md#19-one-account-on-your-own-machine-the-one-line-installers'] },
        { title: 'Pair, back up, and check after reboot', body: [
          'Scan the installer’s invitation or paste it into Parlons Cloud. Set and keep the admin pairing password as prompted and export an encrypted backup.',
          'After restarting the host, check that the service is running, the phone reconnects to the same address, and a test message works. Keep the same data directory when restarting or updating.'
        ], related: 'backup' }
      ]
    },
    trouble: {
      title: 'Fix pairing or connection problems',
      summary: 'Check the host, pairing code, relays, notifications, or guest status.',
      steps: [
        { title: 'Account not found or desktop says starting', route: 'node', body: [
          'Check that the host machine is awake and connected and that the Parlons Node, standalone host, or individual guest account is running. In the Parlons panel, check Node for attached relays. Give it time to connect after a restart.',
          'If the panel will not open, return to the desktop Parlons view and select Reload if available. If startup keeps failing, check the desktop Logs. For an account on someone else’s host, ask its operator to check the account and service status.'
        ] },
        { title: 'Pairing code rejected or waiting for approval', route: 'devices', body: [
          'The code may have been used or replaced. Get a fresh invitation and paste the full text or scan the QR. A request without a code needs approval on a device that already has access.',
          'If the owner invitation button is unavailable, check that the admin pairing password has been set. A guest should ask the host to show a fresh invitation for their own account.'
        ] },
        { title: 'Messages arrive late or only while the phone is open', body: [
          'Allow phone notifications and check that the paired app shows it can reach the account. On Android, use Settings → This device → Keep running in the background if offered. Test with Wi-Fi off to check mobile data.',
          'If chats differ between devices, compare their Parlons addresses and confirm both are paired to the same running account. The desktop’s separate KeetChat inbox and a standalone phone identity have their own history.'
        ] },
        { title: 'Hosted account says offline or paused', route: 'devices', body: [
          'Open Devices → Hosted accounts on the host and select Refresh. Enable hosting if it is stopped. Resume an individual account if it is paused. Check that the host has attached to relays before testing the guest phone again.',
          'If the service still says offline, check the host’s logs or ask its operator. Keep the hosting data directory intact while diagnosing it.'
        ] }
      ]
    }
  };

  const startOptions = [
    ['Run a Parlons account', 'Choose where the account should stay online.', 'host'],
    ['Connect my phone', 'Pair to my account or use an invitation I received.', 'connect'],
    ['Invite someone to their own account', topics.guests.summary, 'guests'],
    ['Manage an existing account', 'Review devices, passwords, backups, and recovery.', 'manage'],
    ['Something isn’t working', topics.trouble.summary, 'trouble']
  ];
  const questions = {
    host: ['Where should your account run?', ['desktop', 'server', 'guest']],
    connect: ['Who runs the account you want to join?', ['owner', 'guest']],
    manage: ['What do you want to manage?', ['devices', 'guests', 'backup']]
  };

  function mount(dialog, trigger, actions) {
    const doc = dialog.ownerDocument;
    let lastRender;
    let searchQuery = '';
    const create = (tag, text = '', className = '') => {
      const element = doc.createElement(tag);
      element.textContent = text;
      if (className) element.className = className;
      return element;
    };
    const button = (label, handler, className = '') => {
      const control = create('button', label, 'cloud-help__button ' + className);
      control.type = 'button';
      control.addEventListener('click', handler);
      return control;
    };

    const header = create('header', '', 'cloud-help__head');
    const title = create('h2', 'Parlons Cloud Help');
    title.id = dialog.id + '-title';
    dialog.setAttribute('aria-labelledby', title.id);
    dialog.lang = 'en';
    header.append(title, button('Close', () => dialog.close()));
    const main = create('div', '', 'cloud-help__main');
    dialog.append(header, main);

    function page(heading, description, render) {
      lastRender = render;
      const h = create('h3', heading);
      h.tabIndex = -1;
      main.replaceChildren(h);
      if (description) main.append(create('p', description, 'cloud-help__intro'));
      main.scrollTop = 0;
      h.focus();
      return main;
    }
    function choices(host, options, choose) {
      const list = create('div', '', 'cloud-help__choices');
      for (const [label, description, key] of options) {
        const control = button('', () => choose(key), 'cloud-help__choice');
        control.append(create('strong', label), create('span', description));
        list.append(control);
      }
      host.append(list);
    }
    function footer(host, ...buttons) {
      const row = create('div', '', 'cloud-help__actions');
      row.append(...buttons);
      host.append(row);
    }
    function home() {
      const host = page('What would you like to do?',
        'Parlons Cloud lets your phone and desktop share one Parlons account. Your account runs on a host and paired devices share its conversations.', home);
      choices(host, startOptions, (key) => questions[key] ? question(key) : guide(key, home));
      footer(host, button('Browse all topics', browse));
    }
    function question(key) {
      const [heading, ids] = questions[key];
      const host = page(heading, '', () => question(key));
      const back = () => question(key);
      choices(host, ids.map((id) => [topics[id].title, topics[id].summary, id]), (id) => guide(id, back));
      footer(host, button('Back', home));
    }
    function browse() {
      const host = page('Browse all topics', '', browse);
      const search = create('input', '', 'cloud-help__search');
      search.type = 'search';
      search.value = searchQuery;
      search.placeholder = 'Search help topics';
      search.setAttribute('aria-label', 'Search help topics');
      const results = create('div');
      const draw = () => {
        searchQuery = search.value;
        const terms = searchQuery.toLowerCase().trim().split(/\s+/);
        const matches = Object.entries(topics).filter(([, topic]) => {
          const text = [topic.title, topic.summary, ...topic.steps.flatMap((step) => [step.title, ...step.body])].join(' ').toLowerCase();
          return terms.every((term) => text.includes(term));
        });
        results.replaceChildren();
        if (matches.length) choices(results, matches.map(([id, topic]) => [topic.title, topic.summary, id]), (id) => guide(id, browse));
        else results.append(create('p', 'No matching topics. Try pairing, backup, relay, or hosting.'));
      };
      search.addEventListener('input', draw);
      host.append(search, results);
      footer(host, button('Back to guided help', home));
      draw();
    }
    function guide(id, back, index = 0) {
      const topic = topics[id];
      const step = topic.steps[index];
      const render = () => guide(id, back, index);
      const host = page(step.title, '', render);
      host.querySelector('h3').before(create('p', topic.title + ' · Step ' + (index + 1) + ' of ' + topic.steps.length, 'cloud-help__progress'));
      for (const paragraph of step.body) host.append(create('p', paragraph));
      for (const [platform, command] of step.commands || []) {
        const details = create('details', '', 'cloud-help__command');
        details.append(create('summary', platform), create('pre', command));
        host.append(details);
      }
      const links = [];
      const destination = actions.routes[step.route];
      if (destination) links.push(button(destination.label, () => {
        dialog.close();
        destination.open();
      }));
      if (step.related) links.push(button(topics[step.related].title, () => guide(step.related, render)));
      if (step.link && actions.openLink) links.push(button(step.link[0], () => actions.openLink(step.link[1])));
      if (links.length) footer(host, ...links);
      footer(host,
        button('Back', index ? () => guide(id, back, index - 1) : back),
        button('Browse all topics', browse),
        index + 1 === topic.steps.length
          ? button('Finish', home, 'cloud-help__primary')
          : button('Next step', () => guide(id, back, index + 1), 'cloud-help__primary'));
    }

    trigger.addEventListener('click', () => {
      if (dialog.open) return;
      dialog.showModal();
      (lastRender || home)();
    });
  }

  globalThis.ParlonsCloudHelp = { mount };
})();
