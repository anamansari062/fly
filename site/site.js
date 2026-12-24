// Play the demo like a GIF unless the visitor prefers less motion.
const video = document.getElementById("demo");
if (video && !matchMedia("(prefers-reduced-motion: reduce)").matches) video.play().catch(() => {});

const copy = document.getElementById("copy");
copy?.addEventListener("click", async () => {
  const text = document.getElementById(copy.dataset.copy).textContent;
  try {
    await navigator.clipboard.writeText(text);
    copy.textContent = "Copied";
  } catch {
    copy.textContent = "Select and copy";
  }
  setTimeout(() => (copy.textContent = "Copy"), 2000);
});
