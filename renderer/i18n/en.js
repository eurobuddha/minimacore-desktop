// English: the source. A key is its own English text, so this catalog holds only what a key cannot say by itself:
// the plural forms ({ one, other }, chosen from params.n). Every key here must be a plural in every other catalog.
(typeof I18N !== "undefined" ? I18N : require("../i18n.js")).add("en", {
  "{n} coins": { one: "{n} coin", other: "{n} coins" },
  "{n} new messages": { one: "{n} new message", other: "{n} new messages" },
  "(and {n} more)": { one: "(and {n} more)", other: "(and {n} more)" },
  // main/inflight.js (what a Shutdown or a Quit would interrupt)
  "{n} AtomiX swaps are not finished. A swap in progress cannot settle {off} and {when}. {back} well before then: if the other side completes its part in the meantime, this app must be running to claim yours.": { one: "1 AtomiX swap is not finished. A swap in progress cannot settle {off} and {when}. {back} well before then: if the other side completes its part in the meantime, this app must be running to claim yours.", other: "{n} AtomiX swaps are not finished. A swap in progress cannot settle {off} and {when}. {back} well before then: if the other side completes its part in the meantime, this app must be running to claim yours." },
  "{n} AtomiX OTC deals are open and cannot go on {off}.": { one: "1 AtomiX OTC deal is open and cannot go on {off}.", other: "{n} AtomiX OTC deals are open and cannot go on {off}." },
  "{n} pool transactions sent in the last hour are not confirmed yet. The app cannot check or finish them {off}.": { one: "1 pool transaction sent in the last hour is not confirmed yet. The app cannot check or finish it {off}.", other: "{n} pool transactions sent in the last hour are not confirmed yet. The app cannot check or finish them {off}." },
  "{n} Exchange trades are sent and not yet answered. While the app is closed they cannot be voided, so the other side could still complete them later at the price you signed. Wait a few minutes until Dexicon, Orders shows no trade waiting.": { one: "1 Exchange trade is sent and not yet answered. While the app is closed it cannot be voided, so the other side could still complete it later at the price you signed. Wait a few minutes until Dexicon, Orders shows no trade waiting.", other: "{n} Exchange trades are sent and not yet answered. While the app is closed they cannot be voided, so the other side could still complete them later at the price you signed. Wait a few minutes until Dexicon, Orders shows no trade waiting." },
  "{n} Exchange trades are sent and not yet answered. While the node is stopped they cannot be voided, so the other side could still complete them later at the price you signed. Wait a few minutes until Dexicon, Orders shows no trade waiting.": { one: "1 Exchange trade is sent and not yet answered. While the node is stopped it cannot be voided, so the other side could still complete it later at the price you signed. Wait a few minutes until Dexicon, Orders shows no trade waiting.", other: "{n} Exchange trades are sent and not yet answered. While the node is stopped they cannot be voided, so the other side could still complete them later at the price you signed. Wait a few minutes until Dexicon, Orders shows no trade waiting." },
  "{n} fills of your Exchange orders have an outcome that is not known yet (the node did not answer when they were posted). The chain decides; the app can only read the answer while it runs.": { one: "1 fill of your Exchange orders has an outcome that is not known yet (the node did not answer when it was posted). The chain decides; the app can only read the answer while it runs.", other: "{n} fills of your Exchange orders have an outcome that is not known yet (the node did not answer when they were posted). The chain decides; the app can only read the answer while it runs." },
  "{n} Exchange orders are still waiting for a block.": { one: "1 Exchange order is still waiting for a block.", other: "{n} Exchange orders are still waiting for a block." },
  "{n} transactions": { one: "{n} transaction", other: "{n} transactions" },
  "Split · {n} coins": { one: "Split · {n} coin", other: "Split · {n} coins" },
  "Consolidation · {n} coins": { one: "Consolidation · {n} coin", other: "Consolidation · {n} coins" },
  "Exported {n} transactions ✓": { one: "Exported {n} transaction ✓", other: "Exported {n} transactions ✓" },
  "{n} holds released.": { one: "{n} hold released.", other: "{n} holds released." },
  "● Reachable: {n} incoming peers": { one: "● Reachable: {n} incoming peer", other: "● Reachable: {n} incoming peers" },
  // what the main process says (renderer/mainsaid.js): its English one / other forms, as main builds them
  "{n} AtomiX swaps not finished": { one: "{n} AtomiX swap not finished", other: "{n} AtomiX swaps not finished" },
  "{n} AtomiX OTC deals open": { one: "{n} AtomiX OTC deal open", other: "{n} AtomiX OTC deals open" },
  "{n} pool transactions not confirmed yet": { one: "{n} pool transaction not confirmed yet", other: "{n} pool transactions not confirmed yet" },
  "{n} pools of this wallet are open (the app keeps them up)": { one: "{n} pool of this wallet is open (the app keeps it up)", other: "{n} pools of this wallet are open (the app keeps them up)" },
  "{n} Exchange trades sent and not yet answered": { one: "{n} Exchange trade sent and not yet answered", other: "{n} Exchange trades sent and not yet answered" },
  "{n} Exchange fills with an outcome not known yet": { one: "{n} Exchange fill with an outcome not known yet", other: "{n} Exchange fills with an outcome not known yet" },
  "{n} Exchange orders waiting for a block": { one: "{n} Exchange order waiting for a block", other: "{n} Exchange orders waiting for a block" },
  "{n} coins behind live Exchange orders or trades (cancel the orders first)": { one: "{n} coin behind live Exchange orders or trades (cancel the orders first)", other: "{n} coins behind live Exchange orders or trades (cancel the orders first)" },
  "{n} AtomiX swaps still in flight, read from AtomiX's store while AtomiX itself has not finished starting (the app holds what is needed to claim or refund them): {ids}": { one: "{n} AtomiX swap still in flight, read from AtomiX's store while AtomiX itself has not finished starting (the app holds what is needed to claim or refund it): {ids}", other: "{n} AtomiX swaps still in flight, read from AtomiX's store while AtomiX itself has not finished starting (the app holds what is needed to claim or refund them): {ids}" },
  "{n} AtomiX swaps still in flight (the app holds what is needed to claim or refund them): {ids}": { one: "{n} AtomiX swap still in flight (the app holds what is needed to claim or refund it): {ids}", other: "{n} AtomiX swaps still in flight (the app holds what is needed to claim or refund them): {ids}" },
  "{n} AtomiX OTC deals still open.": { one: "{n} AtomiX OTC deal still open.", other: "{n} AtomiX OTC deals still open." },
  "{n} PandaPools pools of this wallet are still open: {pools}. These pools belong to the wallet you are replacing. Their funds can only be withdrawn by that wallet. Close them first, or make sure you have its 24 words and a pool backup. The app cannot tell beforehand which wallet you are restoring. If it is this same wallet (the same 24 words), nothing changes for your pools: the wallet is compared before and after, and everything is kept in place.": { one: "{n} PandaPools pool of this wallet is still open: {pools}. These pools belong to the wallet you are replacing. Their funds can only be withdrawn by that wallet. Close them first, or make sure you have its 24 words and a pool backup. The app cannot tell beforehand which wallet you are restoring. If it is this same wallet (the same 24 words), nothing changes for your pools: the wallet is compared before and after, and everything is kept in place.", other: "{n} PandaPools pools of this wallet are still open: {pools}. These pools belong to the wallet you are replacing. Their funds can only be withdrawn by that wallet. Close them first, or make sure you have its 24 words and a pool backup. The app cannot tell beforehand which wallet you are restoring. If it is this same wallet (the same 24 words), nothing changes for your pools: the wallet is compared before and after, and everything is kept in place." },
  "{n} PandaPools transactions still waiting to confirm: {ids}": { one: "{n} PandaPools transaction still waiting to confirm: {ids}", other: "{n} PandaPools transactions still waiting to confirm: {ids}" },
  "{n} Dexicon orders still on the chain, which only this wallet's keys can cancel or collect. Cancel them first: {ids}": { one: "{n} Dexicon order still on the chain, which only this wallet's keys can cancel or collect. Cancel it first: {ids}", other: "{n} Dexicon orders still on the chain, which only this wallet's keys can cancel or collect. Cancel them first: {ids}" },
  "{n} Dexicon orders still waiting for a block.": { one: "{n} Dexicon order still waiting for a block.", other: "{n} Dexicon orders still waiting for a block." },
  "{n} Dexicon trades sent and not yet answered. Wait for them to settle (a few minutes).": { one: "{n} Dexicon trade sent and not yet answered. Wait for it to settle (a few minutes).", other: "{n} Dexicon trades sent and not yet answered. Wait for them to settle (a few minutes)." },
  "Nothing consolidated: {n} coins are held for {why}, and consolidating chooses its own coins and could take one of them. Try again when they are free. Nothing was signed.": { one: "Nothing consolidated: {n} coin is held for {why}, and consolidating chooses its own coins and could take it. Try again when it is free. Nothing was signed.", other: "Nothing consolidated: {n} coins are held for {why}, and consolidating chooses its own coins and could take one of them. Try again when they are free. Nothing was signed." }
});
// ---- Future Cash Next (0.19.181+): generated from the phone's own words where they exist; the rest is in the review list ----
(typeof I18N !== "undefined" ? I18N : require("../i18n.js")).add("en", {
  "{n} Future Cash Next collects or sweeps are under way. {off} the app cannot follow them to their end, and a coin collected onto an at-risk address is not moved to your safe address.": {
    "one": "1 Future Cash Next collect or sweep is under way. {off} the app cannot follow it to its end, and a coin collected onto an at-risk address is not moved to your safe address.",
    "other": "{n} Future Cash Next collects or sweeps are under way. {off} the app cannot follow them to their end, and a coin collected onto an at-risk address is not moved to your safe address."
  },
  "{n} collects are posted and not confirmed yet": {
    "one": "{n} collect is posted and not confirmed yet",
    "other": "{n} collects are posted and not confirmed yet"
  },
  "{n} collected coins on an at-risk address are waiting for their sweep": {
    "one": "{n} collected coin on an at-risk address is waiting for its sweep",
    "other": "{n} collected coins on an at-risk address are waiting for their sweep"
  },
  "{n} sweeps are under way": {
    "one": "{n} sweep is under way",
    "other": "{n} sweeps are under way"
  },
  "{n} collection mints are under way": {
    "one": "{n} collection mint is under way",
    "other": "{n} collection mints are under way"
  },
  "{n} NFT transfers sent in the last hour are not confirmed yet": {
    "one": "{n} NFT transfer sent in the last hour is not confirmed yet",
    "other": "{n} NFT transfers sent in the last hour are not confirmed yet"
  },
  "{n} distributions are under way": {
    "one": "{n} distribution is under way",
    "other": "{n} distributions are under way"
  },
  "{n} Future Cash Next collects or sweeps are still under way, which only this wallet's keys can finish: {ids}": {
    "one": "{n} Future Cash Next collect or sweep is still under way, which only this wallet's keys can finish: {ids}",
    "other": "{n} Future Cash Next collects or sweeps are still under way, which only this wallet's keys can finish: {ids}"
  }
});
