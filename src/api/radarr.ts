import Axios from 'axios';
import env from '../util/env';
import logger from '../util/logger';
import { LetterboxdMovie } from '../scraper';
import Bluebird from 'bluebird';

interface RadarrMovie {
    title: string;
    qualityProfileId: number;
    rootFolderPath: string;
    tmdbId: number;
    minimumAvailability: string;
    monitored: boolean;
    tags: number[];
    addOptions: {
        searchForMovie: boolean;
    }
}

const DEFAULT_TAG_NAME = 'letterboxd';

const axios = Axios.create({
    baseURL: env.RADARR_API_URL,
    headers: {
        'X-Api-Key': env.RADARR_API_KEY
    }
});

// Summarize an error for logging. Axios errors are reduced to the request and
// response details; the raw error would include request headers (the API key).
export function describeError(error: unknown): Record<string, unknown> {
    if (Axios.isAxiosError(error)) {
        return {
            message: error.message,
            code: error.code,
            method: error.config?.method?.toUpperCase(),
            url: error.config ? axios.getUri(error.config) : undefined,
            status: error.response?.status,
            data: error.response?.data
        };
    }
    if (error instanceof Error) {
        return { message: error.message, stack: error.stack };
    }
    return { message: String(error) };
}

export async function getQualityProfileId(profileName: string): Promise<number | null> {
    try {
        logger.debug(`Getting quality profile ID for: ${profileName}`);

        const response = await axios.get('/api/v3/qualityprofile');
        const profiles = response.data;

        const profile = profiles.find((p: any) => p.name === profileName);
        if (profile) {
            logger.debug(`Found quality profile: ${profileName} (ID: ${profile.id})`);
            return profile.id;
        } else {
            const available = profiles.map((p: any) => p.name);
            logger.error({ available }, `Quality profile not found: ${profileName}`);
            return null;
        }
    } catch (error) {
        logger.error({ error: describeError(error) }, 'Error getting quality profiles from Radarr');
        return null;
    }
}

export async function getRootFolder(): Promise<string | null> {
    try {
        const response = await axios.get('/api/v3/rootfolder');
        const rootFolders = response.data;

        if (rootFolders.length > 0) {
            const rootFolder = rootFolders[0].path;
            logger.debug(`Using root folder: ${rootFolder}`);
            return rootFolder;
        } else {
            logger.error('No root folders found in Radarr');
            return null;
        }
    } catch (error) {
        logger.error({ error: describeError(error) }, 'Error getting root folders from Radarr');
        return null;
    }
}

export async function getRootFolderById(id: string) {
    try {
        const response = await axios.get(`/api/v3/rootfolder/${id}`);
        const { data } = response;
        if (data) {
            return data.path;
        } else {
            return null;
        }
    } catch (e) {
        logger.error({ error: describeError(e) }, `Error getting root folder by id: ${id}`);
        return null;
    }
}

export async function getOrCreateTag(tagName: string): Promise<number | null> {
    try {
        logger.debug(`Getting or creating tag: ${tagName}`);

        const response = await axios.get('/api/v3/tag');
        const tags = response.data;

        const existingTag = tags.find((tag: any) => tag.label === tagName);
        if (existingTag) {
            logger.debug(`Tag already exists: ${tagName} (ID: ${existingTag.id})`);
            return existingTag.id;
        }

        logger.debug(`Creating new tag: ${tagName}`);
        const createResponse = await axios.post('/api/v3/tag', {
            label: tagName
        });

        logger.info(`Created tag: ${tagName} (ID: ${createResponse.data.id})`);
        return createResponse.data.id;
    } catch (error) {
        logger.error({ error: describeError(error) }, `Error getting or creating tag ${tagName}`);
        return null;
    }
}

function parseConfiguredTags(): string[] {
    const tags = [DEFAULT_TAG_NAME];

    if (env.RADARR_TAGS) {
        const userTags = env.RADARR_TAGS
            .split(',')
            .map(tag => tag.trim())
            .filter(tag => tag.length > 0);
        tags.push(...userTags);
    }

    return [...new Set(tags)];
}

export async function getAllRequiredTagIds(): Promise<number[]> {
    const tagNames = parseConfiguredTags();
    const tagIdPromises = tagNames.map(tagName => getOrCreateTag(tagName));
    const tagIdsRaw = await Promise.all(tagIdPromises);
    const tagIds = tagIdsRaw.filter((tagId): tagId is number => tagId !== null);

    // Log warnings for any failed tag creations
    tagNames.forEach((tagName, index) => {
        if (tagIdsRaw[index] === null) {
            logger.warn(`Failed to create or retrieve tag: ${tagName}`);
        }
    });

    return tagIds;
}

// Radarr's "Prevent movie from being added to Radarr by lists" checkbox writes to
// the import list exclusions table. Radarr only honours it inside its own import
// list sync, and we add movies via POST /api/v3/movie directly, so we have to
// check the exclusions ourselves or deleted movies get re-added on every run.
export async function getExcludedTmdbIds(): Promise<Set<number>> {
    try {
        const response = await axios.get('/api/v3/exclusions');
        const exclusions = response.data;

        const tmdbIds = new Set<number>(
            (Array.isArray(exclusions) ? exclusions : [])
                .map((exclusion: any) => Number(exclusion?.tmdbId))
                .filter((tmdbId: number) => Number.isInteger(tmdbId) && tmdbId > 0)
        );

        logger.debug(`Found ${tmdbIds.size} import list exclusions in Radarr`);
        return tmdbIds;
    } catch (error) {
        logger.error({ error: describeError(error) }, 'Error getting import list exclusions from Radarr');
        return new Set();
    }
}

export async function upsertMovies(movies: LetterboxdMovie[]): Promise<void> {
    const qualityProfileId = await getQualityProfileId(env.RADARR_QUALITY_PROFILE);

    if (!qualityProfileId) {
        throw new Error('Could not get quality profile ID.');
    }

    const rootFolderPath = !env.RADARR_ROOT_FOLDER_ID ? await getRootFolder() : await getRootFolderById(env.RADARR_ROOT_FOLDER_ID);

    if (!rootFolderPath) {
        throw new Error('Could not get root folder');
    }

    const tagIds = await getAllRequiredTagIds();

    const excludedTmdbIds = await getExcludedTmdbIds();

    const moviesToAdd = movies.filter(movie => {
        const tmdbId = Number(movie.tmdbId);
        if (Number.isInteger(tmdbId) && excludedTmdbIds.has(tmdbId)) {
            logger.info(`Skipping ${movie.name} (TMDB: ${tmdbId}) because it is excluded in Radarr`);
            return false;
        }
        return true;
    });

    const excludedCount = movies.length - moviesToAdd.length;
    if (excludedCount > 0) {
        logger.info(`Skipped ${excludedCount} of ${movies.length} movies excluded in Radarr`);
    }

    await Bluebird.map(moviesToAdd, movie => {
        return addMovie(movie, qualityProfileId, rootFolderPath, tagIds, env.RADARR_MINIMUM_AVAILABILITY);
    });
}

export async function addMovie(movie: LetterboxdMovie, qualityProfileId: number, rootFolderPath: string, tagIds: number[], minimumAvailability: string): Promise<void> {
    try {
        logger.debug(`Adding movie to Radarr: ${movie.name}`);

        if (!movie.tmdbId) {
            logger.info(`Could not add movie ${movie.name} because no tmdb id was found. Is this a TV show?`);
            return;
        }

        const payload: RadarrMovie = {
            title: movie.name,
            qualityProfileId,
            rootFolderPath,
            tmdbId: parseInt(movie.tmdbId),
            minimumAvailability,
            monitored: !env.RADARR_ADD_UNMONITORED,
            tags: tagIds,
            addOptions: {
                searchForMovie: true
            }
        }

        if (env.DRY_RUN) {
            logger.info({ payload }, `[DRY RUN] Would add movie to Radarr: ${payload.title} (TMDB: ${payload.tmdbId})`);
            return;
        }

        const response = await axios.post('/api/v3/movie', payload);

        logger.info(`Successfully added movie: ${payload.title}`);
        logger.debug({ movie: response.data }, `Radarr response for ${payload.title}`);
        return response.data;
    } catch (e: any) {
        if (e.response?.status === 400 && (JSON.stringify(e.response?.data)).includes('This movie has already been added')) {
            logger.debug(`Movie ${movie.name} already exists in Radarr, skipping`);
            return;
        }
        logger.error({ error: describeError(e) }, `Error adding movie ${movie.name} (TMDB: ${movie.tmdbId})`);
    }
}
