# Performance Testing Project with Grafana k6

This project is a replication of the API performance and load testing project for [Automation Exercise](https://automationexercise.com) using **Grafana k6** — a modern, developer-centric open-source load testing tool.

---

## 📂 Project Structure

Within this project directory, you will find the following files:
1. **`k6_performance_test.js`**: The k6 load testing script written in JavaScript.
2. **`README.md`**: This instruction and documentation guide.

No credentials are stored in the repository. k6's `setup()` registers a throwaway login account with a generated email and password before the load starts, and `teardown()` deletes it when the run ends (it runs even when thresholds fail). The `account_lifecycle` scenario also generates a fresh password on every iteration.

---

## ⚙️ Load Scenarios & Parameterization

The k6 script contains two scenarios configured to run concurrently:
1. **`main_load`**: Simulates product listings, brand listings, product search, login, and user detail retrieval.
   * Parameterized VUs (`USERS`), Ramp-Up time (`RAMPUP`), and Test Duration (`DURATION`).
2. **`account_lifecycle`**: Simulates the full CRUD operations on user accounts with unique emails to test lifecycle performance under a low, constant load.
   * Parameterized concurrent VUs (`ACCOUNT_USERS`, default `2`).

---

## 🚀 How to Run the Tests

### Prerequisite: Install k6
You can install k6 using standard package managers:

* **Windows (using winget)**:
  ```bash
  winget install gnu.k6
  ```
* **macOS (using Homebrew)**:
  ```bash
  brew install k6
  ```
* **Linux (Debian/Ubuntu)**:
  ```bash
  sudo gpg -k
  sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD194422B70F34154F7AB0ABC1313ACCA50121
  echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" | sudo tee /etc/apt/sources.list.d/k6.list
  sudo apt-get update
  sudo apt-get install k6
  ```

---

### 1. Dry Run / Smoke Test
Before running a full load test, perform a quick 1-iteration smoke test with 1 Virtual User (VU) to ensure there are no configuration or connection issues:
```bash
k6 run --vus 1 --iterations 1 k6_performance_test.js
```

### 2. Scenario 1: 20 Virtual Users / 1 Minute Load Test
To run a test with 20 parallel users ramping up over 60 seconds:
```bash
k6 run -e USERS=20 -e RAMPUP=60s -e DURATION=60s k6_performance_test.js
```

### 3. Scenario 2: 40 Virtual Users / 1 Minute Stress Test
To run a test with 40 parallel users ramping up over 60 seconds:
```bash
k6 run -e USERS=40 -e RAMPUP=60s -e DURATION=60s k6_performance_test.js
```

---

## 📊 Result Metrics & SLAs

k6 outputs detailed execution metrics directly to the console. The following metrics are monitored:

* **`request_errors`**: The share of requests left without an answer from the application - an HTTP error, no answer at all, or still refused after every repeat. Replicating our JMeter SLA, this must be **less than 5%** (`rate<0.05`).
* **`site_refusals`**: The share of all requests sent that the site refused with `503 queue full` - see [When the site refuses requests](#-when-the-site-refuses-requests). Must be below `MAX_REFUSED_RATE` (default `0.05`).
* **`http_req_failed`**: k6's own count of failed HTTP requests, refusals included. Shown in the summary, no threshold.
* **`http_req_duration`**: The end-to-end request duration of the requests the application answered (`expected_response:true`). We set explicit threshold checks per scenario:
  * **Average Response Time**: < `2000 ms` (`avg<2000`)
  * **95th Percentile Response Time**: < `3000 ms` (`p(95)<3000`)
  * **99th Percentile Response Time**: < `5000 ms` (`p(99)<5000`)
* **`vus`**: Active number of Virtual Users.
* **`iterations`**: Total number of scenario runs completed by all VUs.
* **`http_reqs`**: The throughput rate (total requests/second).
* **`data_received` / `data_sent`**: Data transfer volumes.

If any threshold SLA check is failed, k6 will exit with a non-zero status code, signalling a test failure (perfect for CI/CD integrations).

---

## 🚧 When the site refuses requests

The target is a shared public demo site, and it sheds load: about one request in twenty - more when it is busy - is answered with `503 This website is under heavy load (queue full)`, even with a single user. That used to turn the CI smoke run red in two ways that said nothing about the script: a refusal of the one request in `setup()` ended the run before it started (exit code 107), and a few refusals among some thirty requests crossed the 5% error threshold (exit code 99). A refused `DELETE` also left the test account on the site.

What the script does about it:

* **Refused requests are repeated.** "Queue full" means the request never reached the application, so it is sent again after 1 and 2 seconds (after 2, 4, 6 and 8 seconds in `setup()` and `teardown()`), and the checks run on the answer the application finally gives.
* **Refusals are measured on their own**, as `site_refusals`, instead of being mixed into the error rate and the response times of what the application did answer.
* **How much refusing is acceptable is a parameter**, `MAX_REFUSED_RATE`. The default keeps the 5% SLA, so a real load test still fails when the site cannot carry the load. The CI smoke run passes `-e MAX_REFUSED_RATE=0.5`: its job is to show that the script and the API flows work, and the measured share is printed on the run's summary page.
* **A blocked machine aborts the run.** The site's host answers some machines - hosted CI runners among them - with a bot-verification page instead of the API. k6 cannot pass it, so `setup()` stops the run with exit code 108 and the message `Site blocked this machine: ...`. The workflow shows that as a warning on a green step: nothing was measured, and the warning says why.

A site that stays down still fails the run: when every repeat of the `setup()` request is refused, k6 exits with code 107 and the site's answer in the error message.
