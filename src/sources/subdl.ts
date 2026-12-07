/** @format */

import type { RequestType, ResponseType, SubdlPageProps } from "~/utils/types";
import { languageToCountryCode } from "~/utils/lookup";
import { numberToCardinal } from "~/utils/utils";
import { proxyFetch } from "~/utils/proxy";
import ISO6391 from "iso-639-1";

// SubDL is a Next.js site; its internal data API lives under /_next/data/<buildId>/,
// and the build ID changes on every SubDL deploy. Rather than hardcoding it, we
// scrape it from the homepage and cache it, refreshing when it goes stale.
const BUILD_ID_TTL_MS = 60 * 60 * 1000; // 1 hour
let cachedBuildId: { id: string; fetchedAt: number } | null = null;

async function subdlFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await proxyFetch(url, init);
  } catch (e) {
    // No proxy configured (e.g. local dev) -> go direct.
    if (e instanceof Error && e.message.includes("No proxies available")) {
      return fetch(url, init);
    }
    throw e;
  }
}

async function getBuildId(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedBuildId && Date.now() - cachedBuildId.fetchedAt < BUILD_ID_TTL_MS) {
    return cachedBuildId.id;
  }

  const res = await subdlFetch("https://subdl.com/");
  if (!res.ok) {
    throw new Error(`[SubDL Source] Failed to load homepage for build ID (status ${res.status})`);
  }
  const html = await res.text();
  const match =
    html.match(/"buildId"\s*:\s*"([^"]+)"/) ?? html.match(/\/_next\/static\/([^/"]+)\/_buildManifest\.js/);
  if (!match) {
    throw new Error("[SubDL Source] Could not find Next.js build ID on SubDL homepage");
  }

  cachedBuildId = { id: match[1], fetchedAt: Date.now() };
  console.log(`[SubDL Source] Using build ID: ${match[1]}`);
  return match[1];
}

/**
 * Fetch a SubDL Next.js data path (everything after /_next/data/<buildId>/).
 * If SubDL has redeployed since we cached the build ID, the data URL 404s; in that
 * case we refresh the build ID once and retry.
 */
async function fetchSubdlData(path: string, headers: Record<string, string>): Promise<Response> {
  let buildId = await getBuildId();
  let res = await subdlFetch(`https://subdl.com/_next/data/${buildId}/${path}`, { headers });
  if (res.status === 404) {
    const freshId = await getBuildId(true);
    if (freshId !== buildId) {
      buildId = freshId;
      res = await subdlFetch(`https://subdl.com/_next/data/${buildId}/${path}`, { headers });
    }
  }
  return res;
}

export async function searchSubdl(request: RequestType): Promise<ResponseType[]> {
  console.log(`[SubDL Source] Searching with parameters:`, {
    imdbId: request.imdbId,
    season: request.season,
    episode: request.episode,
    languages: request.languages,
    formats: request.formats,
    encodings: request.encodings,
    hearingImpaired: request.hearingImpaired,
  });

  try {
    const searchApiPath = `en/search/${request.imdbId}.json?slug=${request.imdbId}`;
    const headers = {
      referer: `https://subdl.com/search/${request.imdbId}`,
      "x-nextjs-data": "1",
    };
    const response = await fetchSubdlData(searchApiPath, headers);

    if (!response.ok) {
      throw new Error(
        `SubDL Next.js data API request failed with status ${response.status} for path: ${searchApiPath}`,
      );
    }

    const responseText = await response.text();

    interface SubdlNextSearchResponse {
      pageProps: {
        list: {
          type: "movie" | "tv";
          sd_id: string;
          name: string;
          original_name: string;
          poster_url: string;
          year: number;
          slug: string;
          subtitles_count: number;
        }[];
      };
      __N_SSP: boolean;
    }

    const searchData: SubdlNextSearchResponse = JSON.parse(responseText);

    if (
      !searchData.pageProps ||
      !searchData.pageProps.list ||
      searchData.pageProps.list.length === 0
    ) {
      console.log(
        `[SubDL Source] No results found via Next.js data API for IMDb ID: ${request.imdbId}`,
      );
      return [];
    }

    const searchResultItem = searchData.pageProps.list[0];
    let finalSubtitleApiPath = "";
    let finalReferer = "";
    let seasonSlug: string | null = null;

    if (searchResultItem.type === "movie") {
      console.log(`[SubDL Source] Movie detected.`);
      finalSubtitleApiPath = `en/subtitle/${searchResultItem.sd_id}/${searchResultItem.slug}.json?slug=${searchResultItem.sd_id}&slug=${searchResultItem.slug}`;
      finalReferer = `https://subdl.com/movie/${searchResultItem.slug}`;
    } else if (searchResultItem.type === "tv") {
      // --- TV Show Path ---
      if (request.season === undefined) {
        console.error(
          `[SubDL Source] TV show detected, but no specific season requested. Cannot fetch subtitles without a season slug for this API.`,
        );
        return [];
      }

      console.log(
        `[SubDL Source] TV Show detected (Season ${request.season}), fetching metadata to find season slug...`,
      );

      const metadataApiPath = `en/subtitle/${searchResultItem.sd_id}/${searchResultItem.slug}.json?slug=${searchResultItem.sd_id}&slug=${searchResultItem.slug}`;
      const metadataReferer = `https://subdl.com/tv/${searchResultItem.slug}`;
      const metadataHeaders = { ...headers, referer: metadataReferer };

      console.log(`[SubDL Source] Calling internal Next.js metadata API: ${metadataApiPath}`);
      const metadataResponse = await fetchSubdlData(metadataApiPath, metadataHeaders);

      if (!metadataResponse.ok) {
        throw new Error(
          `SubDL Next.js metadata API request failed with status ${metadataResponse.status}`,
        );
      }

      const metadataResponseText = await metadataResponse.text();
      console.log(`[SubDL Source] Metadata response: ${metadataResponseText}`);

      interface SubdlNextMetadataResponse {
        pageProps: {
          movieInfo: {
            seasons?: { number: string; name: string }[];
            // Include other movieInfo fields if needed, but seasons is critical
          };
          // Other pageProps fields might exist but are not needed here
        };
        __N_SSP: boolean;
      }
      const metadataData: SubdlNextMetadataResponse = JSON.parse(metadataResponseText);
      const seasons = metadataData.pageProps?.movieInfo?.seasons;
      if (!seasons) {
        throw new Error(
          `[SubDL Source] Metadata API response did not contain expected seasons data (pageProps.movieInfo.seasons). Cannot determine season slug.`,
        );
      }

      const seasonInfo = seasons.find((s) => {
        const seasonNumberFromName = s.name.match(/^Season\s*(\d+)/i);
        if (seasonNumberFromName && parseInt(seasonNumberFromName[1]) === request.season) {
          return true;
        }
        const seasonName = numberToCardinal(request.season!);
        return s.number.includes(seasonName) || s.number === `season-${request.season}`;
      });

      if (seasonInfo && seasonInfo.number) {
        seasonSlug = seasonInfo.number;
        console.log(`[SubDL Source] Found season slug: ${seasonSlug}`);
        finalSubtitleApiPath = `en/subtitle/${searchResultItem.sd_id}/${searchResultItem.slug}/${seasonSlug}.json?slug=${searchResultItem.sd_id}&slug=${searchResultItem.slug}&slug=${seasonSlug}`;
        finalReferer = `https://subdl.com/tv/${searchResultItem.slug}/${seasonSlug}`;
      } else {
        throw new Error(
          `[SubDL Source] Could not find matching season slug for season ${request.season} in metadata response.`, // Make this an error
        );
      }
    } else {
      throw new Error(`Unknown search result type: ${searchResultItem.type}`);
    }

    if (!finalSubtitleApiPath) {
      throw new Error("Failed to determine final subtitle API URL.");
    }

    console.log(
      `[SubDL Source] Calling final internal Next.js subtitle API: ${finalSubtitleApiPath}`,
    );
    const finalSubtitleHeaders = { ...headers, referer: finalReferer };

    const finalSubtitleResponse = await fetchSubdlData(finalSubtitleApiPath, finalSubtitleHeaders);

    if (!finalSubtitleResponse.ok) {
      throw new Error(
        `SubDL final Next.js subtitle API request failed with status ${finalSubtitleResponse.status}`,
      );
    }

    const finalSubtitleResponseText = await finalSubtitleResponse.text();

    interface SubdlNextSubtitleResponse {
      pageProps: SubdlPageProps;
      __N_SSP: boolean;
    }

    const finalSubtitleData: SubdlNextSubtitleResponse = JSON.parse(finalSubtitleResponseText);
    const pageProps = finalSubtitleData.pageProps;

    if (!pageProps || !pageProps.movieInfo) {
      throw new Error("Failed to get page properties (pageProps) from the subtitle API endpoint.");
    }

    console.log(
      `[SubDL Source] Movie/Show info from subtitle API: ${pageProps.movieInfo.name} (${pageProps.movieInfo.year})`,
    );

    if (!pageProps.groupedSubtitles) {
      console.log(`[SubDL Source] No subtitles found via subtitle API`);
      return [];
    }

    // Check if this is a TV show search (has both season and episode)
    // This check is now only used for filtering subtitles, not for fetching logic
    const isTvShow = request.season !== undefined && request.episode !== undefined;

    const results: ResponseType[] = [];

    for (const [language, subtitles] of Object.entries(pageProps.groupedSubtitles)) {
      let langCode = "en";
      const lowerLangName = language.toLowerCase().trim();

      // Custom mapping for non-standard language names
      const customLanguageMap: Record<string, string> = {
        "brazillian-portuguese": "pt",
        "brazilian-portuguese": "pt",
        "brazilian portuguese": "pt",
        portugese: "pt",
        "chinese-bg-code": "zh",
        "chinese simplified": "zh",
        "chinese traditional": "zh",
        farsi_persian: "fa",
        "farsi/persian": "fa",
        farsi: "fa",
        ukranian: "uk",
        português: "pt",
        "português-brasileiro": "pt",
        "português-brasil": "pt",
      };

      // Check custom map first, then try ISO6391
      if (lowerLangName in customLanguageMap) {
        langCode = customLanguageMap[lowerLangName];
      } else {
        const isoLangCode = ISO6391.getCode(lowerLangName);
        if (isoLangCode) {
          langCode = isoLangCode.toLowerCase();
        } else {
          console.warn(
            `[SubDL] Could not find code for language name: "${language}", defaulting to 'en'.`,
          );
        }
      }

      if (
        request.languages &&
        request.languages.length > 0 &&
        !request.languages.includes(langCode)
      ) {
        continue;
      }

      for (const subtitle of subtitles) {
        const format = subtitle.quality.toLowerCase();
        if (request.formats && request.formats.length > 0 && !request.formats.includes(format)) {
          continue;
        }

        if (request.hearingImpaired === true && subtitle.hi !== 1) {
          continue;
        }

        if (isTvShow) {
          // for season pages, we need to check if the subtitle matches the requested episode
          // some subtitles have season/episode info, others have it in the title or link

          const hasMatchingEpisode =
            (subtitle.season === request.season && subtitle.episode === request.episode) ||
            (subtitle.title &&
              subtitle.title.match(
                new RegExp(`S0?${request.season}E0?${request.episode}\\b`, "i"),
              )) ||
            (subtitle.link &&
              subtitle.link.match(
                new RegExp(`(^|[^a-z0-9])e0?${request.episode}([^a-z0-9]|$)`, "i"),
              )) ||
            (subtitle.extra &&
              subtitle.extra.match(
                new RegExp(`(^|[^a-z0-9])(ep|episode)\\s*0?${request.episode}([^a-z0-9]|$)`, "i"),
              ));

          if (!hasMatchingEpisode) {
            continue;
          }

          console.log(
            `[SubDL Source] Found matching subtitle for S${request.season}E${request.episode}: ${subtitle.title || subtitle.link}`,
          );
        }

        const downloadUrl = `https://subdl.com/download/${subtitle.bucketLink}`;
        const compatibleUrl = `subdl/${subtitle.n_id || subtitle.id}/${subtitle.link}`;

        const countryCode = languageToCountryCode[langCode] || langCode.toUpperCase();

        let mediaDisplay = pageProps.movieInfo.name;
        if (isTvShow) {
          mediaDisplay = `${pageProps.movieInfo.name} - S${request.season.toString().padStart(2, "0")}E${request.episode.toString().padStart(2, "0")}`;
        }

        results.push({
          id: subtitle.n_id || String(subtitle.id),
          url: compatibleUrl,
          flagUrl: `https://flagsapi.com/${countryCode}/flat/24.png`,
          format: subtitle.quality.toLowerCase(),
          encoding: "UTF-8",
          media: mediaDisplay,
          display: capitalizeFirstLetter(language),
          language: langCode,
          isHearingImpaired: subtitle.hi === 1,
          source: "subdl",
        });
      }
    }

    console.log(`[SubDL Source] Processed ${results.length} subtitle entries`);
    return results;
  } catch (error) {
    console.error(`[SubDL Source] Error searching for subtitles:`, error);
    return [];
  }
}

/**
 * Helper function to capitalize the first letter of a string
 */
function capitalizeFirstLetter(string: string): string {
  return string.charAt(0).toUpperCase() + string.slice(1);
}
