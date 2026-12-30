using Microsoft.Playwright;
using NUnit.Framework;
using NUnit.Framework.Interfaces;
using System.Threading.Tasks;
using AutomationExercise.Tests.Drivers;
using AutomationExercise.Tests.Helpers;
using System.IO;

namespace AutomationExercise.Tests.Base
{
    public class BaseTest
    {
        protected IPlaywright Playwright { get; private set; } = null!;
        protected IBrowser Browser { get; private set; } = null!;
        protected IBrowserContext Context { get; private set; } = null!;
        protected IPage Page { get; private set; } = null!;

        // False until Setup has opened a browser for the current test - see the note in TearDown.
        private bool _driverStarted;

        // Counters read in Setup, so TearDown can say how often the site was overloaded during this test.
        private int _overloadedAtStart;
        private int _recoveredAtStart;

        [SetUp]
        public async Task Setup()
        {
            // Once the site has answered this run with its bot-verification page, no test can reach
            // it. The rest are skipped here, before a browser is started for each of them.
            Infrastructure.SiteAvailability.SkipIfBlocked();

            var driver = await PlaywrightDriver.CreateDriverAsync();
            Playwright = driver.playwright;
            Browser = driver.browser;
            Context = driver.context;
            Page = driver.page;
            _driverStarted = true;
            _overloadedAtStart = PlaywrightDriver.OverloadedAnswers;
            _recoveredAtStart = PlaywrightDriver.OverloadedAnswersRecovered;

            await Context.Tracing.StartAsync(new()
            {
                Screenshots = true,
                Snapshots = true,
                Sources = true
            });
        }

        [TearDown]
        public async Task TearDown()
        {
            // NUnit runs TearDown even when Setup skipped the test, and the fixture instance is shared
            // by all of its tests - so without this check, a skipped test would "close" the previous
            // test's browser a second time.
            if (!_driverStarted)
            {
                return;
            }
            _driverStarted = false;

            var overloaded = PlaywrightDriver.OverloadedAnswers - _overloadedAtStart;
            if (overloaded > 0)
            {
                var recovered = PlaywrightDriver.OverloadedAnswersRecovered - _recoveredAtStart;
                Infrastructure.TestLog.Warn(
                    $"The site answered 503 \"queue full\" {overloaded} time(s) during this test; {recovered} request(s) went through when repeated.");
            }

            var testFailed = TestContext.CurrentContext.Result.Outcome.Status == TestStatus.Failed;
            var testName = TestContext.CurrentContext.Test.Name;

            if (testFailed)
            {
                try
                {
                    var screenshotPath = await ScreenshotHelper.TakeScreenshotAsync(Page, testName);
                    if (!string.IsNullOrEmpty(screenshotPath) && File.Exists(screenshotPath))
                    {
                        AllureHelper.AddScreenshotAttachment("Failure Screenshot", screenshotPath);
                    }
                }
                catch (System.Exception ex)
                {
                    Infrastructure.TestLog.Warn($"Failed to take failure screenshot: {ex.Message}");
                }

                try
                {
                    // Next to the screenshots, in the project's TestResults folder - the folder CI uploads.
                    // The work directory is bin/<config>/<tfm>, which no artifact step picks up, so traces
                    // were written on every failure and never reached anyone. The attempt number keeps a
                    // [Retry] from overwriting the first failure's trace with the second's.
                    var tracesDir = Path.Combine(System.AppDomain.CurrentDomain.BaseDirectory, "..", "..", "..", "TestResults", "traces");
                    Directory.CreateDirectory(tracesDir);
                    var attempt = TestContext.CurrentContext.CurrentRepeatCount + 1;
                    var tracePath = Path.Combine(tracesDir, $"{testName}_attempt{attempt}.zip");
                    await Context.Tracing.StopAsync(new()
                    {
                        Path = tracePath
                    });

                    if (File.Exists(tracePath))
                    {
                        AllureHelper.AddTraceAttachment("Failure Playwright Trace", tracePath);
                    }
                }
                catch (System.Exception ex)
                {
                    Infrastructure.TestLog.Warn($"Failed to save Playwright trace: {ex.Message}");
                }
            }
            else
            {
                try
                {
                    await Context.Tracing.StopAsync();
                }
                catch
                {
                    // Ignore trace stop failures on success
                }
            }

            // Any account this test registered and did not delete itself - typically because it failed
            // part-way - is deleted through the API. A leftover is reported as a warning, not a failure:
            // the test's own verdict stands, but the leak shows up in the results.
            foreach (var email in Infrastructure.AccountCleanup.TakeForCurrentTest())
            {
                // A blocked run is found out on a test's first navigation, before it registers anyone,
                // and the API is behind the same verification page as the site - so there is no account
                // to delete and no way to ask. Checking anyway only produced a false "left on the site".
                if (Infrastructure.SiteAvailability.BlockedReason != null)
                {
                    continue;
                }

                string? problem;
                try
                {
                    problem = await Infrastructure.AccountCleanup.DeleteIfPresentAsync(
                        Playwright, Drivers.PlaywrightDriver.Settings.BaseUrl, email, TestData.TestUsers.RunPassword);
                }
                catch (System.Exception ex)
                {
                    problem = $"cleanup of {email} (password {TestData.TestUsers.RunPassword}) threw: {ex.Message}";
                }

                if (problem != null)
                {
                    Assert.Warn($"Test account may be left on the site: {problem}");
                }
            }

            // Harden teardown against leaks
            try
            {
                if (Context != null)
                {
                    await Context.CloseAsync();
                }
            }
            catch (System.Exception ex)
            {
                Infrastructure.TestLog.Warn($"Error closing browser context: {ex.Message}");
            }
            finally
            {
                try
                {
                    if (Browser != null)
                    {
                        await Browser.CloseAsync();
                    }
                }
                catch (System.Exception ex)
                {
                    Infrastructure.TestLog.Warn($"Error closing browser: {ex.Message}");
                }
                finally
                {
                    try
                    {
                        Playwright?.Dispose();
                    }
                    catch (System.Exception ex)
                    {
                        Infrastructure.TestLog.Warn($"Error disposing Playwright: {ex.Message}");
                    }
                }
            }
        }
    }
}