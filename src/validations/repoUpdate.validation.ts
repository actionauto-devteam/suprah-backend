import Joi from 'joi';

const fullName = Joi.string()
  .trim()
  .pattern(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
  .messages({ 'string.pattern.base': 'fullName must look like owner/repo' });

const category = Joi.string().trim().min(1).max(50);
const branch = Joi.string()
  .trim()
  .min(1)
  .max(200)
  .pattern(/^(?!.*\.\.)(?!\/)[A-Za-z0-9._/-]+$/)
  .messages({ 'string.pattern.base': 'defaultBranch is not a valid branch name' });

export const listRepoUpdatesSchema = {
  query: Joi.object({
    category: Joi.string().trim().max(50).allow(''),
    repo: Joi.string().trim().max(200).allow(''),
    branch: Joi.string().trim().max(200).allow(''),
    author: Joi.string().trim().max(200).allow(''),
    search: Joi.string().trim().max(200).allow(''),
    page: Joi.number().integer().min(1).default(1),
    limit: Joi.number().integer().min(1).max(100).default(25),
  }),
};

export const createTrackedRepositorySchema = {
  body: Joi.object({
    fullName: fullName.required(),
    displayName: Joi.string().trim().min(1).max(120).required(),
    category: category.required(),
    defaultBranch: branch.default('main'),
    enabled: Joi.boolean().default(true),
    key: Joi.string().trim().lowercase().pattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
  }),
};

export const updateTrackedRepositorySchema = {
  params: Joi.object({
    key: Joi.string().trim().required(),
  }),
  body: Joi.object({
    displayName: Joi.string().trim().min(1).max(120),
    category,
    defaultBranch: branch,
    enabled: Joi.boolean(),
    fullName,
  }).min(1),
};

export const syncRepoUpdatesSchema = {
  body: Joi.object({
    repo: Joi.string().trim().max(200).allow('', null),
  }),
  query: Joi.object({
    repo: Joi.string().trim().max(200).allow(''),
  }),
};
