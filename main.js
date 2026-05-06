// Apify SDK - toolkit for building Apify Actors (Read more at https://docs.apify.com/sdk/js/)
import { Actor, log } from 'apify';
// Crawlee - web scraping and browser automation library (Read more at https://crawlee.dev)
import { CheerioCrawler, Dataset, RequestQueue } from 'crawlee';

await Actor.init();

// ─── Input ────────────────────────────────────────────────────────────────────
const {
    searchKeywords = ['wireless earbuds'],
    sources = ['aliexpress', 'cjdropshipping'],
    minOrders = 100,
    minOrderReviewRatio = 10,
    maxPrice = 50,
    minPrice = 1,
    maxRequestsPerCrawl = 200,
    maxProductsPerKeyword = 50,
    proxyConfiguration: proxyConfig,
} = (await Actor.getInput()) ?? {};

if (!searchKeywords || searchKeywords.length === 0) {
    throw new Error('Input validation failed: "searchKeywords" must be a non-empty array.');
}

log.info('Starting Dropshipping Product Research Tool', {
    keywords: searchKeywords,
    sources,
    minOrders,
    minOrderReviewRatio,
    maxPrice,
    minPrice,
});

// ─── Proxy ────────────────────────────────────────────────────────────────────
const proxyConfiguration = await Actor.createProxyConfiguration(proxyConfig);

// ─── Helpers ─────────────────────────────────────────────────────────────────
/**
 * Parse a number string like "1,234 sold" → 1234
 */
function parseNumber(str = '') {
    if (!str) return 0;
    const cleaned = str.replace(/[^0-9.]/g, '');
    return parseFloat(cleaned) || 0;
}

/**
 * Parse price strings like "$12.99" or "US $12.99" → 12.99
 */
function parsePrice(str = '') {
    if (!str) return null;
    const match = str.match(/[\d]+\.?[\d]*/);
    return match ? parseFloat(match[0]) : null;
}

/**
 * Calculate order-to-review ratio safely
 */
function calcRatio(orders, reviews) {
    if (!reviews || reviews === 0) return orders > 0 ? orders : 0;
    return Math.round((orders / reviews) * 100) / 100;
}

// ─── AliExpress URL Builder ───────────────────────────────────────────────────
function buildAliExpressSearchUrl(keyword, page = 1) {
    const encoded = encodeURIComponent(keyword);
    return `https://www.aliexpress.com/wholesale?SearchText=${encoded}&page=${page}&SortType=total_transum_desc`;
}

// ─── CJDropshipping URL Builder ───────────────────────────────────────────────
function buildCJSearchUrl(keyword) {
    const encoded = encodeURIComponent(keyword);
    return `https://cjdropshipping.com/list.html?searchKey=${encoded}&sort=2`; // sort=2 = orders desc
}

// ─── Results store ────────────────────────────────────────────────────────────
const results = [];
const seenUrls = new Set();

// ─── AliExpress Parser ────────────────────────────────────────────────────────
function parseAliExpressListing($, requestUrl, keyword) {
    const products = [];

    // AliExpress search result items
    $('[class*="manhattan--container"]').each((_, el) => {
        try {
            const $el = $(el);

            const title = $el.find('[class*="manhattan--title"]').first().text().trim()
                || $el.find('h3').first().text().trim()
                || $el.find('a[title]').attr('title')?.trim();

            const priceText = $el.find('[class*="manhattan--price-sale"]').first().text().trim()
                || $el.find('[class*="price"]').first().text().trim();

            const ordersText = $el.find('[class*="manhattan--trade"]').first().text().trim()
                || $el.find('[class*="sold"]').first().text().trim();

            const reviewsText = $el.find('[class*="manhattan--review"]').first().text().trim()
                || $el.find('[class*="feedback"]').first().text().trim();

            const imageUrl = $el.find('img').first().attr('src')
                || $el.find('img').first().attr('data-src');

            const linkHref = $el.find('a').first().attr('href') || '';
            const productUrl = linkHref.startsWith('http')
                ? linkHref
                : linkHref
                ? `https:${linkHref}`
                : null;

            if (!title || !productUrl) return;
            if (seenUrls.has(productUrl)) return;

            const price = parsePrice(priceText);
            const orders = parseNumber(ordersText);
            const reviews = parseNumber(reviewsText);
            const ratio = calcRatio(orders, reviews);

            products.push({
                title,
                price,
                orders,
                reviews,
                orderReviewRatio: ratio,
                rating: null,
                shippingInfo: 'Check product page',
                imageUrl: imageUrl || null,
                source: 'aliexpress',
                keyword,
                url: productUrl,
                scrapedAt: new Date().toISOString(),
            });

            seenUrls.add(productUrl);
        } catch (err) {
            log.debug('Error parsing AliExpress item', { error: err.message });
        }
    });

    // Fallback: try generic product card selectors
    if (products.length === 0) {
        $('a[href*="/item/"]').each((_, el) => {
            try {
                const $el = $(el);
                const href = $el.attr('href') || '';
                const productUrl = href.startsWith('http') ? href : `https:${href}`;

                if (!href.includes('/item/')) return;
                if (seenUrls.has(productUrl)) return;

                const title = $el.attr('title') || $el.find('span').first().text().trim();
                if (!title || title.length < 3) return;

                const imageUrl = $el.find('img').first().attr('src')
                    || $el.find('img').first().attr('data-src');

                products.push({
                    title,
                    price: null,
                    orders: 0,
                    reviews: 0,
                    orderReviewRatio: 0,
                    rating: null,
                    shippingInfo: 'Check product page',
                    imageUrl: imageUrl || null,
                    source: 'aliexpress',
                    keyword,
                    url: productUrl,
                    scrapedAt: new Date().toISOString(),
                });

                seenUrls.add(productUrl);
            } catch (err) {
                log.debug('Error parsing AliExpress fallback item', { error: err.message });
            }
        });
    }

    return products;
}

// ─── CJDropshipping Parser ────────────────────────────────────────────────────
function parseCJListing($, requestUrl, keyword) {
    const products = [];

    // CJDropshipping product cards
    $('.goods-item, .product-item, [class*="goods"], [class*="product-card"]').each((_, el) => {
        try {
            const $el = $(el);

            const title = $el.find('.goods-name, .product-name, h3, [class*="name"]').first().text().trim();
            const priceText = $el.find('.price, [class*="price"], .cost').first().text().trim();
            const ordersText = $el.find('[class*="sold"], [class*="order"], [class*="sales"]').first().text().trim();
            const reviewsText = $el.find('[class*="review"], [class*="rating-count"]').first().text().trim();
            const ratingText = $el.find('[class*="rating"], .stars').first().text().trim();
            const imageUrl = $el.find('img').first().attr('src')
                || $el.find('img').first().attr('data-src');
            const linkHref = $el.find('a').first().attr('href') || '';
            const productUrl = linkHref.startsWith('http')
                ? linkHref
                : linkHref
                ? `https://cjdropshipping.com${linkHref}`
                : null;

            if (!title || !productUrl) return;
            if (seenUrls.has(productUrl)) return;

            const price = parsePrice(priceText);
            const orders = parseNumber(ordersText);
            const reviews = parseNumber(reviewsText);
            const rating = parseNumber(ratingText) || null;
            const ratio = calcRatio(orders, reviews);

            products.push({
                title,
                price,
                orders,
                reviews,
                orderReviewRatio: ratio,
                rating,
                shippingInfo: 'CJ Shipping available',
                imageUrl: imageUrl || null,
                source: 'cjdropshipping',
                keyword,
                url: productUrl,
                scrapedAt: new Date().toISOString(),
            });

            seenUrls.add(productUrl);
        } catch (err) {
            log.debug('Error parsing CJ item', { error: err.message });
        }
    });

    return products;
}

// ─── Filter products by user criteria ────────────────────────────────────────
function meetsFilters(product) {
    const { price, orders, orderReviewRatio } = product;

    if (orders < minOrders) return false;
    if (orderReviewRatio < minOrderReviewRatio) return false;
    if (price !== null && price > maxPrice) return false;
    if (price !== null && price < minPrice) return false;

    return true;
}

// ─── Build initial request list ───────────────────────────────────────────────
const startUrls = [];
const keywordPageTracker = {}; // keyword → pages queued

for (const keyword of searchKeywords) {
    keywordPageTracker[keyword] = 1;

    if (sources.includes('aliexpress')) {
        startUrls.push({
            url: buildAliExpressSearchUrl(keyword, 1),
            userData: { source: 'aliexpress', keyword, page: 1 },
        });
    }

    if (sources.includes('cjdropshipping')) {
        startUrls.push({
            url: buildCJSearchUrl(keyword),
            userData: { source: 'cjdropshipping', keyword, page: 1 },
        });
    }
}

// ─── Crawler ──────────────────────────────────────────────────────────────────
const crawler = new CheerioCrawler({
    proxyConfiguration,
    maxRequestsPerCrawl,
    maxConcurrency: 5,
    requestHandlerTimeoutSecs: 60,
    additionalMimeTypes: ['application/json', 'text/plain'],

    async requestHandler({ request, $, log, crawler: c }) {
        const { source, keyword, page } = request.userData;
        log.info(`Scraping ${source} — keyword: "${keyword}", page: ${page}`, { url: request.url });

        let pageProducts = [];

        if (source === 'aliexpress') {
            pageProducts = parseAliExpressListing($, request.url, keyword);
        } else if (source === 'cjdropshipping') {
            pageProducts = parseCJListing($, request.url, keyword);
        }

        log.info(`Found ${pageProducts.length} raw products on page`, { keyword, source, page });

        // Apply filters and save
        const keywordResults = results.filter(r => r.keyword === keyword && r.source === source);
        let saved = 0;

        for (const product of pageProducts) {
            if (keywordResults.length + saved >= maxProductsPerKeyword) break;

            if (meetsFilters(product)) {
                await Dataset.pushData(product);
                results.push(product);
                saved++;
                log.debug(`Saved product: "${product.title}" ratio=${product.orderReviewRatio}`);
            }
        }

        log.info(`Saved ${saved} qualifying products for "${keyword}" on ${source}`, { page });

        // Paginate AliExpress if we need more products and found items
        if (
            source === 'aliexpress'
            && pageProducts.length > 0
            && results.filter(r => r.keyword === keyword && r.source === 'aliexpress').length < maxProductsPerKeyword
        ) {
            const nextPage = page + 1;
            if (nextPage <= 5) { // Cap at 5 pages
                const nextUrl = buildAliExpressSearchUrl(keyword, nextPage);
                await c.addRequests([{
                    url: nextUrl,
                    userData: { source: 'aliexpress', keyword, page: nextPage },
                }]);
            }
        }
    },

    async failedRequestHandler({ request, error, log }) {
        log.warning(`Request failed: ${request.url}`, { error: error.message });
    },
});

await crawler.run(startUrls);

// ─── Summary ──────────────────────────────────────────────────────────────────
const totalSaved = results.length;
log.info('✅ Scraping complete!', {
    totalProductsSaved: totalSaved,
    keywords: searchKeywords,
    sources,
    filters: { minOrders, minOrderReviewRatio, minPrice, maxPrice },
});

if (totalSaved === 0) {
    log.warning(
        'No products matched the filters. Try lowering minOrders or minOrderReviewRatio.'
    );
}

await Actor.exit();
