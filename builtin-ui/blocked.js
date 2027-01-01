const params = new URLSearchParams(location.search);
const site = params.get("site") || "This website";
const reason = params.get("reason") || "Verified malware, phishing, or credential-harvesting threat.";
document.getElementById("blocked-host").textContent = `${site} was blocked`;
document.getElementById("blocked-reason").textContent = `Why it was blocked: ${reason}`;
document.getElementById("go-back-btn").addEventListener("click", () => {
  if (history.length > 1) history.back();
  else location.href = chrome.runtime.getURL("newtab.html");
});
