const assert = require("node:assert/strict")
const { chromium } = require("playwright")

const BASE_URL = (
  process.env.STAGING_URL || "https://staging.appnetwise.com"
).replace(/\/$/, "")

const ROUTES = [
  "/",
  "/about-us/",
  "/services/",
  "/complywise/",
  "/contact/",
  "/blog/",
  "/blog/?category=%E0%A4",
  "/blog/unleashing-ai-innovation-highlights/",
  "/blog/dev-containers-new-era-in-development/",
]

const EXPECTED_SANDBOX_TOKENS = [
  "allow-forms",
  "allow-scripts",
  "allow-same-origin",
  "allow-popups",
  "allow-popups-to-escape-sandbox",
  "allow-modals",
]

async function checkRoute(browser, path) {
  const context = await browser.newContext()
  const page = await context.newPage()
  const consoleErrors = []
  const pageErrors = []

  await page.addInitScript(() => {
    window.__cspViolations = []
    document.addEventListener("securitypolicyviolation", event => {
      window.__cspViolations.push({
        directive: event.violatedDirective,
        blockedURI: event.blockedURI,
      })
    })
  })

  page.on("console", msg => {
    if (msg.type() === "error") {
      const text = msg.text()
      // Embedded Microsoft Forms registers legacy unload handlers blocked by browser Permissions-Policy
      if (text.includes("Permissions policy violation: unload is not allowed")) {
        return
      }
      consoleErrors.push(text)
    }
  })
  page.on("pageerror", err => {
    pageErrors.push(err.message)
  })

  try {
    const response = await page.goto(`${BASE_URL}${path}`, {
      waitUntil: "networkidle",
      timeout: 30000,
    })
    assert.ok(response, `No response for ${path}`)
    assert.ok(
      response.status() < 400,
      `Unexpected HTTP ${response.status()} for ${path}`
    )

    const cspViolations = await page.evaluate(
      () => window.__cspViolations || []
    )
    assert.deepEqual(cspViolations, [], `CSP violations on ${path}`)
    assert.deepEqual(pageErrors, [], `Page errors on ${path}`)
    assert.deepEqual(consoleErrors, [], `Console errors on ${path}`)

    const referrer = await page
      .locator('meta[name="referrer"]')
      .getAttribute("content")
    assert.equal(
      referrer,
      "strict-origin-when-cross-origin",
      `Unexpected referrer on ${path}`
    )

    const csp = await page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute("content")
    assert.ok(
      csp && csp.includes("default-src 'self'"),
      `Missing CSP meta tag on ${path}`
    )

    const robots = await page
      .locator('meta[name="robots"]')
      .getAttribute("content")
    assert.equal(
      robots,
      "noindex, nofollow",
      `Missing staging noindex on ${path}`
    )

    if (path === "/contact/") {
      const iframe = page.locator('iframe[title="ANW Contact Form"]')
      const src = await iframe.getAttribute("src")
      const sandbox = await iframe.getAttribute("sandbox")
      const referrerPolicy = await iframe.getAttribute("referrerpolicy")

      assert.match(src || "", /^https:\/\/forms\.cloud\.microsoft\//)
      for (const token of EXPECTED_SANDBOX_TOKENS) {
        assert.ok(
          (sandbox || "").includes(token),
          `Missing sandbox token ${token}`
        )
      }
      assert.equal(referrerPolicy, "strict-origin-when-cross-origin")
    }

    if (
      path.startsWith("/blog/") &&
      path !== "/blog/" &&
      !path.includes("?category=")
    ) {
      const jsonLdScripts = await page
        .locator('script[type="application/ld+json"]')
        .allTextContents()
      assert.ok(
        jsonLdScripts.length >= 3,
        `Expected JSON-LD scripts on ${path}`
      )
      for (const raw of jsonLdScripts) {
        JSON.parse(raw)
      }

      const postIds = await page.evaluate(() =>
        Array.from(document.querySelectorAll(".post-body [id]")).map(
          el => el.id
        )
      )
      for (const id of postIds) {
        assert.match(id, /^post-/, `Unprefixed post id ${id} on ${path}`)
      }

      const brokenImages = await page.evaluate(() =>
        Array.from(document.querySelectorAll(".post-body img"))
          .filter(img => !img.complete || img.naturalWidth === 0)
          .map(img => img.src)
      )
      assert.deepEqual(brokenImages, [], `Broken post images on ${path}`)
    }
  } finally {
    await context.close()
  }
}

async function main() {
  const browser = await chromium.launch({ headless: true })
  try {
    for (const route of ROUTES) {
      await checkRoute(browser, route)
      console.log(`PASS ${route}`)
    }
  } finally {
    await browser.close()
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
