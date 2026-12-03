try {
  var t = localStorage.getItem("hortus-theme")
  var dark = t === "dark" || (t !== "light" && matchMedia("(prefers-color-scheme: dark)").matches)
  document.documentElement.classList.toggle("dark", dark)
  document.documentElement.style.colorScheme = dark ? "dark" : "light"
} catch (e) {}
