const assert = require("node:assert/strict")
const { chromium } = require("playwright")

const BASE_URL = (
  process.env.STAGING_URL || "https://staging.appnetwise.com"
).replace(/\/$/, "")

const CORE_ROUTES = [
  "/",
  "/about-us/",
  "/services/",
  "/complywise/",
  "/contact/",
  "/blog/",
  "/blog/?category=%E0%A4",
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
  const firstPartyHttpErrors = []
  const expectedOrigin = new URL(BASE_URL).origin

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
    if (msg.type() !== "error") return
    const text = msg.text()
    const sourceUrl = msg.location()?.url || ""
    const isFirstParty = !sourceUrl || sourceUrl.startsWith(expectedOrigin)
    const isCspError = /Content Security Policy|Refused to/i.test(text)
    if (isFirstParty || isCspError) {
      consoleErrors.push(sourceUrl ? `${text} (${sourceUrl})` : text)
    }
  })
  page.on("pageerror", err => {
    pageErrors.push(err.message)
  })
  page.on("response", res => {
    if (res.url().startsWith(expectedOrigin) && res.status() >= 400) {
      firstPartyHttpErrors.push(`${res.status()} ${res.url()}`)
    }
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
    assert.deepEqual(
      firstPartyHttpErrors,
      [],
      `First-party HTTP errors on ${path}`
    )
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
      // Organization + WebSite (gatsby-ssr.js) + BlogPosting (blog-details.js)
      const jsonLdScripts = await page
        .locator('script[type="application/ld+json"]')
        .allTextContents()
      assert.equal(
        jsonLdScripts.length,
        3,
        `Expected 3 JSON-LD scripts on ${path}`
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

      const invalidImages = await page.evaluate(() => {
        const origin = window.location.origin
        return Array.from(document.querySelectorAll(".post-body img"))
          .filter(img => {
            if (!img.src) return true
            if (img.src.startsWith(origin) || img.src.startsWith("data:")) {
              return !img.complete || img.naturalWidth === 0
            }
            return !img.src.startsWith("https:")
          })
          .map(img => img.src || "(missing src)")
      })
      assert.deepEqual(invalidImages, [], `Invalid post images on ${path}`)
    }

    if (path === "/blog/") {
      return await page.evaluate(() => {
        const seen = new Set()
        for (const a of document.querySelectorAll('a[href^="/blog/"]')) {
          const href = a.getAttribute("href") || ""
          if (href !== "/blog/" && !href.includes("?") && !href.includes("#")) {
            seen.add(href)
          }
        }
        return Array.from(seen).slice(0, 2)
      })
    }
    return []
  } finally {
    await context.close()
  }
}

async function main() {
  const browser = await chromium.launch({ headless: true })
  try {
    let discoveredPosts = []
    for (const route of CORE_ROUTES) {
      const found = await checkRoute(browser, route)
      if (route === "/blog/") discoveredPosts = found
      console.log(`PASS ${route}`)
    }
    assert.ok(discoveredPosts.length > 0, "No blog posts discovered on /blog/")
    for (const postPath of discoveredPosts) {
      await checkRoute(browser, postPath)
      console.log(`PASS ${postPath}`)
    }
  } finally {
    await browser.close()
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
