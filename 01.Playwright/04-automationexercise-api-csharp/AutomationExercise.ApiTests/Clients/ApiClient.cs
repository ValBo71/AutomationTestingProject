using Microsoft.Playwright;
using NUnit.Framework;
using System;
using System.Collections.Generic;
using System.Text;
using System.Threading.Tasks;
using AutomationExercise.ApiTests.Helpers;

namespace AutomationExercise.ApiTests.Clients
{
    public class ApiClient
    {
        protected readonly IAPIRequestContext Request;

        public ApiClient(IAPIRequestContext request)
        {
            Request = request;
        }

        // Waits before each repeat of a refused request: four tries in all, about ten seconds at the longest.
        private static readonly int[] RefusedRepeatDelaysMs = { 1500, 3000, 6000 };

        /// <summary>
        /// Sends a request and repeats it while the site refuses it with
        /// 503 "This website is under heavy load (queue full)".
        ///
        /// The site is a shared public demo and sheds load this way for about one request in twenty,
        /// whoever is asking. Every test here asserts HTTP 200 first, so a single refusal failed the test -
        /// and, in a TearDown, broke the cleanup that parses the answer as JSON. A refusal is not an answer
        /// from the API under test: the request was turned away before the application saw it, so sending
        /// it again - a POST or a DELETE included - does nothing twice.
        ///
        /// Only that page is repeated. Any other answer, another 503 included, goes back to the test as it
        /// is; and if the site is still refusing after the last repeat, the test gets the refusal and fails
        /// on it.
        /// </summary>
        private static async Task<IAPIResponse> SendAsync(string method, Func<Task<IAPIResponse>> send)
        {
            var response = await send();

            foreach (var delayMs in RefusedRepeatDelaysMs)
            {
                if (!await IsQueueFullAsync(response)) break;

                TestContext.Out.WriteLine(
                    $"The site refused {method} {response.Url} with 503 \"queue full\"; repeating in {delayMs} ms.");
                await response.DisposeAsync();
                await Task.Delay(delayMs);
                response = await send();
            }

            return response;
        }

        private static async Task<bool> IsQueueFullAsync(IAPIResponse response)
        {
            return response.Status == 503
                && (await response.TextAsync()).Contains("queue full", StringComparison.OrdinalIgnoreCase);
        }

        protected async Task<IAPIResponse> ExecuteGetAsync(string endpoint, Dictionary<string, object>? queryParams = null)
        {
            var options = new APIRequestContextOptions();
            if (queryParams != null)
            {
                options.Params = queryParams;
            }

            var response = await SendAsync("GET", () => Request.GetAsync(endpoint, options));

            AllureHelper.AttachRequest("GET", response.Url);
            
            var body = await response.TextAsync();
            AllureHelper.AttachResponse(response.Status, body: body);

            return response;
        }

        protected async Task<IAPIResponse> ExecutePostAsync(string endpoint, Dictionary<string, object>? formData = null)
        {
            var options = new APIRequestContextOptions();
            string? bodyString = null;
            if (formData != null)
            {
                var form = Request.CreateFormData();
                var sb = new StringBuilder();
                foreach (var kvp in formData)
                {
                    var valStr = kvp.Value?.ToString() ?? string.Empty;
                    form.Set(kvp.Key, valStr);
                    sb.AppendLine($"{kvp.Key}: {valStr}");
                }
                options.Form = form;
                bodyString = sb.ToString();
            }

            var response = await SendAsync("POST", () => Request.PostAsync(endpoint, options));

            AllureHelper.AttachRequest("POST", response.Url, body: bodyString);
            
            var body = await response.TextAsync();
            AllureHelper.AttachResponse(response.Status, body: body);

            return response;
        }

        protected async Task<IAPIResponse> ExecutePutAsync(string endpoint, Dictionary<string, object>? formData = null)
        {
            var options = new APIRequestContextOptions();
            string? bodyString = null;
            if (formData != null)
            {
                var form = Request.CreateFormData();
                var sb = new StringBuilder();
                foreach (var kvp in formData)
                {
                    var valStr = kvp.Value?.ToString() ?? string.Empty;
                    form.Set(kvp.Key, valStr);
                    sb.AppendLine($"{kvp.Key}: {valStr}");
                }
                options.Form = form;
                bodyString = sb.ToString();
            }

            var response = await SendAsync("PUT", () => Request.PutAsync(endpoint, options));

            AllureHelper.AttachRequest("PUT", response.Url, body: bodyString);
            
            var body = await response.TextAsync();
            AllureHelper.AttachResponse(response.Status, body: body);

            return response;
        }

        protected async Task<IAPIResponse> ExecuteDeleteAsync(string endpoint, Dictionary<string, object>? formData = null)
        {
            var options = new APIRequestContextOptions();
            string? bodyString = null;
            if (formData != null)
            {
                var form = Request.CreateFormData();
                var sb = new StringBuilder();
                foreach (var kvp in formData)
                {
                    var valStr = kvp.Value?.ToString() ?? string.Empty;
                    form.Set(kvp.Key, valStr);
                    sb.AppendLine($"{kvp.Key}: {valStr}");
                }
                options.Form = form;
                bodyString = sb.ToString();
            }

            var response = await SendAsync("DELETE", () => Request.DeleteAsync(endpoint, options));

            AllureHelper.AttachRequest("DELETE", response.Url, body: bodyString);
            
            var body = await response.TextAsync();
            AllureHelper.AttachResponse(response.Status, body: body);

            return response;
        }
    }
}
