import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { Rate } from 'k6/metrics';

// Read environment variables with defaults
const BASE_URL = __ENV.BASE_URL || 'https://automationexercise.com';
const USERS = parseInt(__ENV.USERS || '20', 10);
const RAMPUP = __ENV.RAMPUP || '60s';
const DURATION = __ENV.DURATION || '60s';

// The site is a shared public demo and sheds load: about one request in twenty - more under load - is
// turned away with "503 This website is under heavy load (queue full)" before the application sees it.
// Those refusals are measured on their own, apart from what the application answers:
//   site_refusals  - share of all requests sent that were refused that way;
//   request_errors - share of requests left without an answer from the application: an HTTP error, no
//                    answer at all, or still refused after every repeat.
const siteRefusals = new Rate('site_refusals');
const requestErrors = new Rate('request_errors');

// How much refusing a run tolerates. The default is the 5% SLA; the CI smoke run, which checks that the
// script and the API flows work rather than how much the site can carry, passes a looser value.
const MAX_REFUSED_RATE = parseFloat(__ENV.MAX_REFUSED_RATE || '0.05');

// Seconds to wait before repeating a refused request: inside a scenario, and in setup()/teardown(),
// where one refused request would otherwise end the whole run or leave the login account behind.
const REPEAT_DELAYS_S = [1, 2];
const SETUP_REPEAT_DELAYS_S = [2, 4, 6, 8];

// No stored credentials: setup() registers a throwaway login account for this run with a generated
// password, and teardown() deletes it. The run used to log in to a permanent account whose password
// sat in a JSON file in the repo, and which stayed on the public site between runs.
function generatePassword() {
  return `k6_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

export const options = {
  scenarios: {
    main_load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: RAMPUP, target: USERS },
        { duration: DURATION, target: USERS },
      ],
      gracefulRampDown: '5s',
      exec: 'mainLoadScenario',
    },
    account_lifecycle: {
      executor: 'constant-vus',
      vus: parseInt(__ENV.ACCOUNT_USERS || '2', 10),
      duration: DURATION,
      exec: 'accountLifecycleScenario',
    },
  },
  thresholds: {
    // SLA criteria
    request_errors: ['rate<0.05'], // Error Rate < 5%
    site_refusals: [`rate<${MAX_REFUSED_RATE}`], // Requests refused with "queue full"
    // Response times of the requests the application answered; a refusal comes back in a quarter of a
    // second and would only flatter the averages.
    'http_req_duration{scenario:main_load,expected_response:true}': [
      'avg<2000',   // Average Response Time < 2000 ms
      'p(95)<3000',  // 95th Percentile < 3000 ms
      'p(99)<5000',  // 99th Percentile < 5000 ms
    ],
    'http_req_duration{scenario:account_lifecycle,expected_response:true}': [
      'avg<2000',
      'p(95)<3000',
      'p(99)<5000',
    ],
  },
};

const headers = {
  'Content-Type': 'application/x-www-form-urlencoded',
  'Accept': 'application/json',
  'User-Agent': 'k6 Performance Test',
};

function isQueueFull(res) {
  return res.status === 503 && typeof res.body === 'string' && res.body.includes('queue full');
}

// The site's host answers some machines - hosted CI runners among them - with a page that asks a browser
// to prove it is not automated. k6 is not a browser and cannot pass it.
function isVerificationPage(res) {
  return typeof res.body === 'string'
    && (res.body.includes('Please wait while your request is being verified') || res.body.includes('<title>One moment, please...</title>'));
}

// Sends one request and repeats it while the site refuses it with "queue full". A refusal means the
// request never reached the application, so sending it again - a POST included - does nothing twice.
function send(method, url, body, repeatDelays = REPEAT_DELAYS_S) {
  let repeats = 0;
  for (;;) {
    const res = http.request(method, url, body, { headers });
    const refused = isQueueFull(res);
    siteRefusals.add(refused);
    if (!refused || repeats >= repeatDelays.length) {
      requestErrors.add(refused || res.status === 0 || res.status >= 400);
      return res;
    }
    sleep(repeatDelays[repeats++]);
  }
}

function accountForm(name, email, password) {
  return {
    name,
    email,
    password,
    title: 'Mr',
    birth_date: '01',
    birth_month: '01',
    birth_year: '1990',
    firstname: 'First',
    lastname: 'Last',
    company: 'Company',
    address1: 'Address1',
    address2: 'Address2',
    country: 'Canada',
    zipcode: '12345',
    state: 'State',
    city: 'City',
    mobile_number: '1234567890',
  };
}

// Runs once, before any VU. Its return value is handed to every scenario function and to teardown().
export function setup() {
  const user = {
    email: `performance_k6_login_${Date.now()}_${Math.floor(Math.random() * 100000)}@example.com`,
    password: generatePassword(),
  };

  const res = send('POST', `${BASE_URL}/api/createAccount`, accountForm('K6 Login User', user.email, user.password), SETUP_REPEAT_DELAYS_S);
  if (isVerificationPage(res)) {
    // Nothing can be measured from here. The run is aborted (exit code 108) rather than failed: this says
    // nothing about the site's performance or about the script. The CI workflow looks for this message.
    exec.test.abort(`Site blocked this machine: ${BASE_URL} answered with its bot-verification page instead of the API, so the load test cannot run from here.`);
  }
  let code;
  try {
    code = JSON.parse(res.body).responseCode;
  } catch (e) {
    code = undefined;
  }
  if (code !== 201) {
    // Try to remove whatever may have been created, then stop: every login check would fail anyway.
    send('DELETE', `${BASE_URL}/api/deleteAccount`, { email: user.email, password: user.password }, SETUP_REPEAT_DELAYS_S);
    throw new Error(`setup: registering the login account answered ${res.status} ${String(res.body).slice(0, 300)}`);
  }
  return { user };
}

// Runs once after all VUs finish - also when thresholds fail - so the login account never outlives the run.
export function teardown(data) {
  if (!data || !data.user) {
    return; // setup() stopped before it registered an account
  }
  send('DELETE', `${BASE_URL}/api/deleteAccount`, { email: data.user.email, password: data.user.password }, SETUP_REPEAT_DELAYS_S);

  // deleteAccount answers 404 both for a missing account and for a wrong password, so its reply proves
  // nothing; looking the account up afterwards does.
  const after = send('GET', `${BASE_URL}/api/getUserDetailByEmail?email=${encodeURIComponent(data.user.email)}`, null, SETUP_REPEAT_DELAYS_S);
  let gone = false;
  try {
    gone = JSON.parse(after.body).responseCode === 404;
  } catch (e) {
    gone = false;
  }
  check(after, { 'Teardown: login account deleted': () => gone });
  if (!gone) {
    // The password is included on purpose: it is generated for this run only, and without it the
    // leftover account could not be deleted by hand.
    console.warn(`Login account may be left on the site: ${data.user.email} (password ${data.user.password})`);
  }
}

// 1. MAIN LOAD SCENARIO
export function mainLoadScenario(data) {
  const baseUrl = BASE_URL;

  // GET All Products List
  let resProducts = send('GET', `${baseUrl}/api/productsList`);
  check(resProducts, {
    'GET Products: HTTP Status is 200': (r) => r.status === 200,
    'GET Products: JSON responseCode is 200': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.responseCode === 200;
      } catch (e) {
        return false;
      }
    },
    'GET Products: Body has products list': (r) => r.body.includes('products'),
  });
  sleep(Math.random() * 1.5 + 0.5); // Think time: 0.5s - 2.0s

  // GET All Brands List
  let resBrands = send('GET', `${baseUrl}/api/brandsList`);
  check(resBrands, {
    'GET Brands: HTTP Status is 200': (r) => r.status === 200,
    'GET Brands: JSON responseCode is 200': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.responseCode === 200;
      } catch (e) {
        return false;
      }
    },
    'GET Brands: Body has brands list': (r) => r.body.includes('brands'),
  });
  sleep(Math.random() * 1.5 + 0.5);

  // POST Search Product
  const searchProduct = __ENV.SEARCH_PRODUCT || 'tshirt';
  let resSearch = send('POST', `${baseUrl}/api/searchProduct`, { search_product: searchProduct });
  check(resSearch, {
    'POST Search: HTTP Status is 200': (r) => r.status === 200,
    'POST Search: JSON responseCode is 200': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.responseCode === 200;
      } catch (e) {
        return false;
      }
    },
    'POST Search: Body contains products': (r) => r.body.includes('products'),
  });
  sleep(Math.random() * 1.5 + 0.5);

  // POST Verify Login
  const user = data.user;
  let resLogin = send('POST', `${baseUrl}/api/verifyLogin`, { email: user.email, password: user.password });
  check(resLogin, {
    'POST Login: HTTP Status is 200': (r) => r.status === 200,
    'POST Login: JSON responseCode is 200': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.responseCode === 200;
      } catch (e) {
        return false;
      }
    },
    'POST Login: Body message User exists!': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.message === 'User exists!';
      } catch (e) {
        return false;
      }
    },
  });
  sleep(Math.random() * 1.5 + 0.5);

  // GET User Detail By Email
  let resUserDetail = send('GET', `${baseUrl}/api/getUserDetailByEmail?email=${encodeURIComponent(user.email)}`);
  check(resUserDetail, {
    'GET UserDetail: HTTP Status is 200': (r) => r.status === 200,
    'GET UserDetail: JSON responseCode is 200': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.responseCode === 200;
      } catch (e) {
        return false;
      }
    },
    'GET UserDetail: Body contains user': (r) => r.body.includes('user'),
  });
  sleep(Math.random() * 1.5 + 0.5);
}

// 2. ACCOUNT LIFECYCLE SCENARIO
export function accountLifecycleScenario() {
  const baseUrl = BASE_URL;

  // Generate unique credentials per execution
  const threadNum = exec.vu.idInTest;
  const timestamp = Date.now();
  const randomNum = Math.floor(Math.random() * 1000);
  const uniqueEmail = `performance_k6_${threadNum}_${timestamp}_${randomNum}@example.com`;
  const uniqueName = `User_K6_${threadNum}_${timestamp}`;
  const password = generatePassword();

  // Create Account
  let resCreate = send('POST', `${baseUrl}/api/createAccount`, accountForm(uniqueName, uniqueEmail, password));
  
  check(resCreate, {
    'Create: HTTP Status is 200': (r) => r.status === 200,
    'Create: JSON responseCode is 201': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.responseCode === 201;
      } catch (e) {
        return false;
      }
    },
    'Create: Body contains User created!': (r) => r.body.includes('User created!'),
  });
  sleep(Math.random() * 2 + 1); // sleep 1s - 3s

  // Get User Details
  let resDetail = send('GET', `${baseUrl}/api/getUserDetailByEmail?email=${encodeURIComponent(uniqueEmail)}`);
  check(resDetail, {
    'GetDetails: HTTP Status is 200': (r) => r.status === 200,
    'GetDetails: JSON responseCode is 200': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.responseCode === 200;
      } catch (e) {
        return false;
      }
    },
    'GetDetails: Body contains user': (r) => r.body.includes('user'),
  });
  sleep(Math.random() * 2 + 1);

  // Update Account
  let resUpdate = send('PUT', `${baseUrl}/api/updateAccount`, {
    name: `${uniqueName}_Updated`,
    email: uniqueEmail,
    password: password,
    title: 'Mr',
    birth_date: '02',
    birth_month: '02',
    birth_year: '1991',
    firstname: 'FirstUpdated',
    lastname: 'LastUpdated',
    company: 'CompanyUpdated',
    address1: 'Address1Updated',
    address2: 'Address2Updated',
    country: 'Canada',
    zipcode: '54321',
    state: 'StateUpdated',
    city: 'CityUpdated',
    mobile_number: '0987654321',
  });
  
  check(resUpdate, {
    'Update: HTTP Status is 200': (r) => r.status === 200,
    'Update: JSON responseCode is 200': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.responseCode === 200;
      } catch (e) {
        return false;
      }
    },
    'Update: Body contains User updated!': (r) => r.body.includes('User updated!'),
  });
  sleep(Math.random() * 2 + 1);

  // Delete Account
  let resDelete = send('DELETE', `${baseUrl}/api/deleteAccount`, {
    email: uniqueEmail,
    password: password,
  });
  
  check(resDelete, {
    'Delete: HTTP Status is 200': (r) => r.status === 200,
    'Delete: JSON responseCode is 200': (r) => {
      try {
        let json = JSON.parse(r.body);
        return json.responseCode === 200;
      } catch (e) {
        return false;
      }
    },
    'Delete: Body contains Account deleted!': (r) => r.body.includes('Account deleted!'),
  });
  sleep(Math.random() * 2 + 1);
}
