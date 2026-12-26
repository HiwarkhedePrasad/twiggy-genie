import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import type { CatalogSnapshot, Dish, Restaurant } from "./types.js";

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

function loadCatalog(): CatalogSnapshot {
  const restaurants = readJson<Restaurant[]>(path.join(config.dataDir, "restaurants.json"));
  const dishes = readJson<Dish[]>(path.join(config.dataDir, "dishes.json"));

  const groups: Record<string, Restaurant[]> = {};
  for (const r of restaurants) (groups[r.city] ??= []).push(r);

  const cityCenters: Record<string, { lat: number; lng: number }> = {};
  for (const [city, list] of Object.entries(groups)) {
    cityCenters[city] = {
      lat: list.reduce((s, r) => s + r.lat, 0) / list.length,
      lng: list.reduce((s, r) => s + r.lng, 0) / list.length,
    };
  }

  const restaurantById: Record<string, Restaurant> = {};
  const cityByRestaurant: Record<string, string> = {};
  for (const r of restaurants) {
    restaurantById[r.id] = r;
    cityByRestaurant[r.id] = r.city;
  }
  const dishById: Record<string, Dish> = {};
  for (const d of dishes) {
    dishById[d.id] = d;
    // defensive: allergens must be a list
    if (!Array.isArray(d.allergens)) (d as Dish).allergens = [];
  }

  return { restaurants, dishes, cityCenters, cityByRestaurant, restaurantById, dishById };
}

export const catalog: CatalogSnapshot = loadCatalog();
