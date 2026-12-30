using Microsoft.Playwright;
using NUnit.Framework;
using System;
using System.IO;
using System.Threading.Tasks;
using AutomationExercise.Tests.Helpers;

namespace AutomationExercise.Tests.Infrastructure
{
    /// <summary>
    /// Opens the site, and tells apart the three things it may answer with: itself, its "heavy load"
    /// page, and its bot-verification page.
    ///
    /// The last one is why this suite went red on GitHub in most runs from late October 2026. The
    /// site's host screens some visitors - hosted CI runners in particular - with a page titled
    /// "One moment, please..." that runs a script, asks the browser to prove it is not automated,
    /// and reloads itself every five seconds. A browser driven by Playwright does not pass, so the
    /// real site never arrives: every test then timed out on its first click, twice (there is a
    /// retry), and a blocked run took over twenty minutes to report 26 failures that said nothing
    /// about the site's features or about the tests.
    ///
    /// Nothing here tries to get past that page. The suite waits a while in case the check passes
    /// on its own, and when it does not, the tests are skipped with the reason - the honest result
    /// for a run that never reached the application under test. Anything else that goes wrong still
    /// fails as before.
    /// </summary>
    public static class SiteAvailability
    {
        // How the verification page identifies itself. Either marker is enough: the title is what a
        // browser tab shows, the sentence is the only text on the page.
        private const string VerificationTitle = "One moment, please...";
        private const string VerificationText = "Please wait while your request is being verified";

        /// <summary>Written when a run is blocked, for the CI step that reports it. See the workflow.</summary>
        public const string BlockedMarkerFileName = "site-blocked.txt";

        private static readonly object Gate = new();
        private static volatile string? _blockedReason;

        static SiteAvailability()
        {
            // A marker left by an earlier local run must not be read as this run's verdict.
            try
            {
                File.Delete(BlockedMarkerPath());
            }
            catch (Exception)
            {
                // Nothing to delete, or the folder is not there yet - both are fine.
            }
        }

        /// <summary>Why the run is being skipped, or null while the site is reachable.</summary>
        public static string? BlockedReason => _blockedReason;

        /// <summary>
        /// Skips the current test when an earlier one has already found the site blocked. Called before
        /// a browser is started, so the rest of a blocked run costs seconds instead of minutes.
        /// </summary>
        public static void SkipIfBlocked()
        {
            var reason = _blockedReason;
            if (reason != null)
            {
                Assert.Ignore(reason);
            }
        }

        public static async Task GotoWithRetryAsync(
            IPage page, string url, int maxAttempts = 3, int baseDelayMs = 3000, int verificationPatienceMs = 30000)
        {
            for (int attempt = 1; attempt <= maxAttempts; attempt++)
            {
                try
                {
                    TestLog.Debug($"Navigating to {url} (Attempt {attempt}/{maxAttempts})");
                    await page.GotoAsync(url, new PageGotoOptions { WaitUntil = WaitUntilState.DOMContentLoaded });

                    if (await IsVerificationPageAsync(page) == true)
                    {
                        TestLog.Warn($"The site answered with its bot-verification page. Waiting up to {verificationPatienceMs / 1000}s for it to pass...");
                        if (!await VerificationPassesAsync(page, verificationPatienceMs))
                        {
                            await SkipRunAsBlockedAsync(page, url, verificationPatienceMs);
                        }
                        TestLog.Debug("The verification page passed on its own; the site is reachable.");
                    }

                    var bodyText = await page.Locator("body").InnerTextAsync();
                    
                    if (bodyText.Contains("heavy load (queue full)", StringComparison.OrdinalIgnoreCase) || 
                        bodyText.Contains("too many people are accessing this website", StringComparison.OrdinalIgnoreCase))
                    {
                        if (attempt == maxAttempts)
                        {
                            throw new InvalidOperationException($"The website is under heavy load (queue full) after {maxAttempts} attempts.");
                        }
                        
                        int delay = baseDelayMs * attempt;
                        TestLog.Warn($"Website overloaded. Retrying in {delay}ms...");
                        await page.WaitForTimeoutAsync(delay);
                        continue;
                    }
                    
                    return;
                }
                catch (PlaywrightException ex) when (attempt < maxAttempts)
                {
                    int delay = baseDelayMs * attempt;
                    TestLog.Warn($"Navigation Playwright error: {ex.Message}. Retrying in {delay}ms...");
                    await page.WaitForTimeoutAsync(delay);
                }
                catch (TimeoutException ex) when (attempt < maxAttempts)
                {
                    int delay = baseDelayMs * attempt;
                    TestLog.Warn($"Navigation timeout error: {ex.Message}. Retrying in {delay}ms...");
                    await page.WaitForTimeoutAsync(delay);
                }
            }
            throw new InvalidOperationException($"Failed to navigate to {url} after {maxAttempts} attempts.");
        }

        /// <returns>
        /// true or false when the page could be read; null when it could not - the verification page
        /// reloads itself every few seconds, and a read that lands in the middle of a reload proves
        /// nothing either way.
        /// </returns>
        private static async Task<bool?> IsVerificationPageAsync(IPage page)
        {
            try
            {
                if (string.Equals((await page.TitleAsync()).Trim(), VerificationTitle, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }

                return (await page.ContentAsync()).Contains(VerificationText, StringComparison.OrdinalIgnoreCase);
            }
            catch (PlaywrightException)
            {
                return null;
            }
        }

        /// <summary>
        /// Gives the check time to pass: a visitor it accepts is sent on to the real page by one of the
        /// reloads. Looks once a second, and only a clear "this is no longer the verification page"
        /// counts as passed.
        /// </summary>
        private static async Task<bool> VerificationPassesAsync(IPage page, int patienceMs)
        {
            var deadline = DateTime.UtcNow.AddMilliseconds(patienceMs);
            while (DateTime.UtcNow < deadline)
            {
                await page.WaitForTimeoutAsync(1000);
                if (await IsVerificationPageAsync(page) == false)
                {
                    return true;
                }
            }
            return false;
        }

        /// <summary>
        /// Records that the site is blocking this run and skips the current test. Every later test is
        /// then skipped in SetUp (see <see cref="SkipIfBlocked"/>) without opening a browser.
        /// </summary>
        private static async Task SkipRunAsBlockedAsync(IPage page, string url, int waitedMs)
        {
            // One line, no line breaks and no percent signs: CI passes it to a workflow command as is.
            var reason =
                $"Site blocked this machine: {url} answered with its bot-verification page " +
                $"(\"{VerificationText}...\") instead of the site and kept doing so for {waitedMs / 1000} seconds. " +
                "The tests cannot reach the application from here, so they are skipped. " +
                "This says nothing about the site's features or about the tests.";

            bool firstToNotice;
            lock (Gate)
            {
                firstToNotice = _blockedReason == null;
                _blockedReason ??= reason;
            }

            if (firstToNotice)
            {
                TestLog.Warn(reason);
                WriteBlockedMarker(reason);

                // What the browser was actually shown, next to the reason in the report.
                var screenshotPath = await ScreenshotHelper.TakeScreenshotAsync(page, "site-blocked");
                if (!string.IsNullOrEmpty(screenshotPath) && File.Exists(screenshotPath))
                {
                    try
                    {
                        AllureHelper.AddScreenshotAttachment("What the site answered with", screenshotPath);
                    }
                    catch (Exception ex)
                    {
                        TestLog.Warn($"Could not attach the screenshot of the verification page: {ex.Message}");
                    }
                }
            }

            Assert.Ignore(reason);
        }

        // The project's TestResults folder - the one CI already reads the .trx from.
        private static string BlockedMarkerPath() =>
            Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "..", "..", "TestResults", BlockedMarkerFileName);

        private static void WriteBlockedMarker(string reason)
        {
            try
            {
                var path = BlockedMarkerPath();
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                File.WriteAllText(path, reason + Environment.NewLine);
            }
            catch (Exception ex)
            {
                // The marker only feeds a CI annotation; failing to write it must not change a verdict.
                TestLog.Warn($"Could not write {BlockedMarkerFileName}: {ex.Message}");
            }
        }
    }
}
