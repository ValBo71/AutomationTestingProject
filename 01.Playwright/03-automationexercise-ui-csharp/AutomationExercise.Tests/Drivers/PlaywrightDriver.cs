using Microsoft.Playwright;
using System.Threading.Tasks;
using AutomationExercise.Tests.Config;
using Microsoft.Extensions.Configuration;
using System;
using System.IO;

namespace AutomationExercise.Tests.Drivers
{
    public class PlaywrightDriver
    {
        private static TestSettings? _settings;

        public static TestSettings Settings
        {
            get
            {
                if (_settings == null)
                {
                    var config = new ConfigurationBuilder()
                        .SetBasePath(AppDomain.CurrentDomain.BaseDirectory)
                        .AddJsonFile("Config/appsettings.json", optional: false, reloadOnChange: true)
                        .Build();

                    _settings = new TestSettings();
                    config.GetSection("TestSettings").Bind(_settings);
                }
                return _settings;
            }
        }

        public static async Task<(IPlaywright playwright, IBrowser browser, IBrowserContext context, IPage page)> CreateDriverAsync()
        {
            var playwright = await Microsoft.Playwright.Playwright.CreateAsync();
            
            // Allow overriding headless mode and slow motion via environment variables
            string? headlessEnv = Environment.GetEnvironmentVariable("HEADLESS") 
                                  ?? Environment.GetEnvironmentVariable("TestSettings__Headless");
            bool headless = !string.IsNullOrEmpty(headlessEnv)
                ? bool.Parse(headlessEnv)
                : Settings.Headless;

            string? slowMoEnv = Environment.GetEnvironmentVariable("SLOW_MO_MS") 
                                ?? Environment.GetEnvironmentVariable("TestSettings__SlowMoMs");
            int slowMoMs = !string.IsNullOrEmpty(slowMoEnv)
                ? int.Parse(slowMoEnv)
                : Settings.SlowMoMs;

            BrowserTypeLaunchOptions launchOptions = new BrowserTypeLaunchOptions
            {
                Headless = headless,
                SlowMo = slowMoMs > 0 ? slowMoMs : null
            };


            IBrowser browser;
            switch (Settings.Browser.ToLower())
            {
                case "firefox":
                    browser = await playwright.Firefox.LaunchAsync(launchOptions);
                    break;
                case "webkit":
                    browser = await playwright.Webkit.LaunchAsync(launchOptions);
                    break;
                case "chromium":
                default:
                    browser = await playwright.Chromium.LaunchAsync(launchOptions);
                    break;
            }

            var context = await browser.NewContextAsync();
            context.SetDefaultTimeout(Settings.TimeoutSeconds * 1000);

            // Block ads, consent overlays and trackers by host. Matching the host matters: the earlier
            // glob patterns such as "**/*google*" never matched these requests, because "*" in a Playwright
            // glob does not cross a "/", so only the last path segment was tested. The ad scripts
            // (pagead2.googlesyndication.com) and the "fundingchoices" vignette overlay that covers the
            // page therefore still loaded, and were a large part of why these tests needed retries.
            await context.RouteAsync(url => IsBlockedHost(url), route => route.AbortAsync());

            // The site's own pages and form posts: asked again when the site answers "queue full".
            await context.RouteAsync(url => IsSiteUrl(url), RetryWhenOverloadedAsync);

            var page = await context.NewPageAsync();
            return (playwright, browser, context, page);
        }

        /// <summary>How many times the site answered 503, and how many of those a repeat got past.</summary>
        public static int OverloadedAnswers => _overloadedAnswers;
        public static int OverloadedAnswersRecovered => _overloadedAnswersRecovered;
        private static int _overloadedAnswers;
        private static int _overloadedAnswersRecovered;

        // Waits before each repeat. Four tries in all, a little over ten seconds at the longest - well
        // inside the 30 seconds a locator waits for the page that follows.
        private static readonly int[] OverloadRetryDelaysMs = { 1500, 3000, 6000 };

        /// <summary>
        /// Repeats a request the site turned away with 503 "This website is under heavy load (queue
        /// full)", and hands the page the first answer that is not one.
        ///
        /// The site is a shared public demo and sheds load this way many times an hour. A 503 on the
        /// first page of a test was already retried (SiteAvailability.GotoWithRetryAsync), but most
        /// navigations in a test are clicks and form posts, and there the "queue full" page simply
        /// replaced the cart, the payment form or the sign-up result: the next locator waited 30
        /// seconds for a page that was never going to come, and the whole test was run again from the
        /// top - which put still more load on a site that was already refusing it.
        ///
        /// "Queue full" means the request was turned away before the application saw it, so sending
        /// the same request again - a POST included - repeats nothing. Only pages, form posts and
        /// XHR calls are handled; images and styles go straight through. Redirects are not followed
        /// here: the browser has to see a 302 itself, or the address bar would keep the old URL.
        /// </summary>
        private static async Task RetryWhenOverloadedAsync(IRoute route)
        {
            var resourceType = route.Request.ResourceType;
            if (resourceType != "document" && resourceType != "xhr" && resourceType != "fetch")
            {
                await route.ContinueAsync();
                return;
            }

            try
            {
                var response = await route.FetchAsync(new RouteFetchOptions { MaxRedirects = 0 });
                var wasOverloaded = false;

                foreach (var delayMs in OverloadRetryDelaysMs)
                {
                    if (response.Status != 503) break;

                    wasOverloaded = true;
                    System.Threading.Interlocked.Increment(ref _overloadedAnswers);
                    await Task.Delay(delayMs);
                    response = await route.FetchAsync(new RouteFetchOptions { MaxRedirects = 0 });
                }

                if (response.Status == 503)
                {
                    // Still overloaded after every repeat: the page gets the 503 and the test fails on it.
                    System.Threading.Interlocked.Increment(ref _overloadedAnswers);
                }
                else if (wasOverloaded)
                {
                    System.Threading.Interlocked.Increment(ref _overloadedAnswersRecovered);
                }

                await route.FulfillAsync(new RouteFulfillOptions { Response = response });
            }
            catch (PlaywrightException)
            {
                // The page or the context closed while the request was in flight - nobody is waiting
                // for this answer any more.
            }
        }

        private static bool IsSiteUrl(string url)
        {
            return Uri.TryCreate(url, UriKind.Absolute, out var uri)
                && Uri.TryCreate(Settings.BaseUrl, UriKind.Absolute, out var site)
                && string.Equals(uri.Host, site.Host, StringComparison.OrdinalIgnoreCase);
        }

        // Covers googlesyndication, fundingchoicesmessages.google.com, googletagmanager, fonts.googleapis
        // and the other trackers the site loads; the site itself (automationexercise.com) matches none.
        private static readonly string[] BlockedHostFragments =
            { "google", "doubleclick", "facebook", "quantserve", "adservice", "analytics" };

        private static bool IsBlockedHost(string url)
        {
            if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return false;
            foreach (var fragment in BlockedHostFragments)
            {
                if (uri.Host.Contains(fragment, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }
    }
}