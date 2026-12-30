# Automation Exercise - Playwright & NUnit Test Suite

[![Playwright .NET Tests](https://github.com/ValBo71/AutomationTestingProject/actions/workflows/playwright-dotnet-tests.yml/badge.svg)](https://github.com/ValBo71/AutomationTestingProject/actions/workflows/playwright-dotnet-tests.yml)

This repository contains a maintainable Playwright test framework using the Page Object Model targeting [Automation Exercise](https://automationexercise.com/), covering all 26 official test scenarios. 


The tests are written in C# utilizing **Playwright** for fast and reliable browser automation and **NUnit** as the test framework.

---

## 🛠️ Technology Stack & Features

* **Language/Framework:** C# (.NET 9.0)
* **Automation Library:** Playwright (Headed/Headless mode support)
* **Test runner:** NUnit 3.14
* **Design Pattern:** Page Object Model (POM) for clean, maintainable, and reusable page interactions
* **Reporting:** Allure Reports integration with detailed step-by-step logs and screenshots on failure
* **Resiliency Features:** a page or form post the site turns away with `503` "heavy load (queue full)" is
  asked for again before the browser ever sees the refusal - see
  [When the site is overloaded](#-when-the-site-is-overloaded) - and ad, consent-overlay and tracker hosts are
  blocked by host name (both in `Drivers/PlaywrightDriver.cs`).
* **A blocked run is skipped, not failed:** when the site answers with its bot-verification page instead of
  itself, the tests are skipped with that reason - see [When the site blocks the run](#-when-the-site-blocks-the-run).
* **`[RetryOnError(2)]` on every test:** the target is a busy public demo site, so a test gets a second attempt.
  NUnit's own `[Retry]` repeats only after a failed assertion; a Playwright timeout is an exception, so it was
  never retried. `Infrastructure/RetryOnErrorAttribute.cs` repeats on both, with a fresh browser context.
  A retry can hide a genuinely flaky test, which is why a failed attempt keeps its own screenshot and trace
  (`TestResults/traces/<test>_attempt<n>.zip`) instead of being overwritten by the next one.
* **No accounts left behind:** every email a test generates is tracked; `BaseTest.TearDown` deletes any account
  still on the site through the site's API and confirms it is gone, including when a test fails part-way.
  A leftover is reported as a test warning with its email and one-off password.

---

## 📂 Project Structure

```text
03-automationexercise-ui-csharp/
│
├── AutomationExercise.sln           # Visual Studio Solution File
├── .gitignore                       # Git ignore rules (bin, obj, TestResults, allure, etc. are ignored)
├── README.md                        # Project documentation
│
└── AutomationExercise.Tests/        # Main Test Project
    ├── Base/
    │   └── BaseTest.cs              # Base setup/teardown (browser initialization, cookies, cleanup)
    ├── Config/
    │   ├── appsettings.json         # Browser, Headless, and SlowMo configurations
    │   └── allureConfig.json        # Allure results folder paths
    ├── Drivers/
    │   └── PlaywrightDriver.cs      # Browser context, blocks ads/trackers, repeats requests answered 503
    ├── Helpers/
    │   ├── AllureHelper.cs          # Helper to wrap Playwright steps into Allure steps
    │   ├── RandomDataGenerator.cs   # Unique emails/names; every email is tracked for cleanup
    │   └── ScreenshotHelper.cs      # Failure screenshots into TestResults/Screenshots
    ├── Infrastructure/
    │   ├── AccountCleanup.cs        # Deletes leftover test accounts through the API
    │   ├── SiteAvailability.cs      # Navigation retry on heavy load; skips the run when the site blocks it
    │   └── TestLog.cs               # Test log output
    ├── Pages/                       # Page Object classes (POM)
    │   ├── HomePage.cs
    │   ├── LoginPage.cs
    │   ├── SignupPage.cs
    │   └── ...
    ├── Selectors/                   # Centralized selectors to prevent duplication
    │   └── CommonSelectors.cs
    ├── TestData/                    # Static/dynamic mock test data templates
    └── Tests/                       # Test suites grouped by feature
        ├── AccountTests.cs
        ├── CartTests.cs
        ├── CheckoutTests.cs
        ├── ProductTests.cs
        └── ...
```

---

## ⚙️ Configuration

Configurations can be changed in [appsettings.json](./AutomationExercise.Tests/Config/appsettings.json):

```json
{
  "TestSettings": {
    "BaseUrl": "https://automationexercise.com",
    "Browser": "Chromium",
    "Headless": false,
    "TimeoutSeconds": 30,
    "SlowMoMs": 500
  }
}
```

* **`Headless`**: Set to `true` to run tests silently in the background, or `false` to see the browser window.
* **`SlowMoMs`**: Adds a delay in milliseconds between actions. Set to `500` to easily observe button clicks and typing actions visually.
* **`TimeoutSeconds`**: Default timeout for Playwright actions and waits.

CI overrides `Headless` and `SlowMoMs` with the `HEADLESS` and `SLOW_MO_MS` environment variables.

---

## 🚀 Running the Tests

Ensure you have the [.NET 9.0 SDK](https://dotnet.microsoft.com/download) installed.

### 1. Restore & Build the project
```bash
dotnet build
```

### 2. Run the complete suite
```bash
dotnet test
```

### 3. Run specific test case(s)
To run a specific test by name:
```bash
dotnet test --filter "Name~PlaceOrder_RegisterWhileCheckout"
```

---

## 🚧 When the site blocks the run

From late October 2026 this suite was red on GitHub in most scheduled runs while passing locally. The
Playwright trace of a failed test showed why: the runner never received the site. The site's host answers some
visitors - hosted CI runners among them - with a verification page (*"One moment, please..."*,
*"Please wait while your request is being verified..."*) that runs a script, asks the browser to prove it is not
automated, and reloads itself every five seconds. A browser driven by Playwright does not pass (the page's own
report lists `webdriverCheck`, `userAgentCheck` and `appVersionCheck` as failed), so the real page never
arrives. Every test timed out on its first click, twice because of the retry, and a blocked run spent over
twenty minutes reporting 26 failures that said nothing about the site or about the tests.

The suite does not try to get past that page. What it does instead, in `Infrastructure/SiteAvailability.cs`:

* every test opens the site through `GotoWithRetryAsync`, which recognises the verification page by its title
  and its text;
* it waits up to 30 seconds in case the check passes on its own - if it does, the test carries on as usual;
* if it does not, the test is **skipped** with the reason, and every later test is skipped in `SetUp` before a
  browser is started. A blocked run now ends in about half a minute: `Skipped: 26`, exit code 0;
* a screenshot of what the site answered with is attached to the first skipped test, and
  `TestResults/site-blocked.txt` is written for CI.

Skipped tests keep the job green, so the workflow has a *Report a Blocked Run* step that turns the marker
into a warning on the run's summary page. A green run with that warning means "nothing was tested, and this is
why" - not "everything passed". Any other failure - a timeout on a page that did load, a failed assertion -
still fails the run exactly as before.

Whether a given run is blocked depends on the address the runner happens to get, which is why the same commit
could be green one week and red the next.

---

## 🐢 When the site is overloaded

The site is a shared public demo, and several times an hour it turns a request away with
`503 This website is under heavy load (queue full)`. The first page of a test was already retried, but most
navigations in a test are clicks and form posts - *Add to cart*, *Sign up*, *Pay and Confirm Order* - and there
the "queue full" page simply replaced the page the test expected. The next locator waited 30 seconds for
something that was never going to appear, the whole test was started again from the top (adding load to a site
already refusing it), and a run of 26 tests ended with one to three red ones.

`PlaywrightDriver.RetryWhenOverloadedAsync` deals with it where it happens, on the network:

* requests for the site's own pages, form posts and XHR calls go through a route handler;
* an answer of `503` is not handed to the page - the same request is sent again after 1.5, 3 and 6 seconds,
  and the page receives the first answer that is not a `503`. "Queue full" means the request was refused
  before the application saw it, so repeating it - a `POST` included - does nothing twice;
* if the site still answers `503` after the last repeat, the page gets that answer and the test fails on it,
  as it should: a site that stays down for ten seconds is not a blip;
* each test that met a `503` logs how many it met and how many went through when repeated, so the report
  shows how much the site was struggling during a run.

Images, styles and scripts are left alone.

---

## 📊 Allure Reporting

The test suite generates Allure-compatible XML/JSON results automatically on execution.

### Prerequisites
Install the Allure command-line tool globally via npm:
```bash
npm install -g allure-commandline
```

### Generate & View Report

1. Navigate to the compilation output folder:
   ```bash
   cd AutomationExercise.Tests/bin/Debug/net9.0
   ```

2. Compile the XML results into an HTML report:
   ```bash
   allure generate allure-results --clean -o allure-report
   ```

3. Start a local server to view the dashboard in your browser:
   ```bash
   allure open allure-report
   ```
